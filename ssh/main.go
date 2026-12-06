// ore's SSH gateway: an SSH server for git that runs in a Cloudflare
// Container behind ore's Worker (src/ssh/container.ts). It checks the
// client's public key with ore, then replays git's requests over ore's
// smart HTTP endpoints as the key's owner (git.go). It holds no state and
// no credential but the secret it signs requests with.
//
// Configuration, from the environment:
//
//	ORE_URL             ore's address, such as https://git.wonbyte.dev
//	SSH_GATEWAY_SECRET  shared with the Worker; signs every request
//	SSH_HOST_KEY        the server's host key, a PEM private key
//	LISTEN              where to listen; default :2222
package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
)

// A client has handshakeTimeout to authenticate, and a connection may
// sit idle (no bytes either way) for idleTimeout, so silent connections
// cannot hold the server's slots. Variables so tests can shorten them.
var (
	handshakeTimeout = 10 * time.Second
	idleTimeout      = 5 * time.Minute
)

const (
	maxConnections  = 1024
	minSecretLength = 32
)

// idleConn ends a connection after idleTimeout without traffic, once
// armed (after the handshake, which has its own fixed deadline).
type idleConn struct {
	net.Conn
	armed atomic.Bool
}

func (c *idleConn) touch() {
	if c.armed.Load() {
		_ = c.Conn.SetDeadline(time.Now().Add(idleTimeout))
	}
}

func (c *idleConn) Read(b []byte) (int, error) {
	c.touch()
	return c.Conn.Read(b)
}

func (c *idleConn) Write(b []byte) (int, error) {
	c.touch()
	return c.Conn.Write(b)
}

func main() {
	listen := os.Getenv("LISTEN")
	if listen == "" {
		listen = ":2222"
	}
	server, err := newServer(os.Getenv("ORE_URL"), os.Getenv("SSH_GATEWAY_SECRET"), os.Getenv("SSH_HOST_KEY"))
	if err != nil {
		log.Fatalf("ore-ssh: %v", err)
	}
	listener, err := net.Listen("tcp", listen)
	if err != nil {
		log.Fatalf("ore-ssh: %v", err)
	}
	log.Printf("ore-ssh: listening on %s", listener.Addr())
	log.Fatal(server.serve(listener))
}

type server struct {
	ore    *oreClient
	config *ssh.ServerConfig
	slots  chan struct{}
}

func newServer(base, secret, hostKey string) (*server, error) {
	if base == "" {
		return nil, errors.New("ORE_URL is not set")
	}
	if len(secret) < minSecretLength {
		return nil, fmt.Errorf("SSH_GATEWAY_SECRET must be at least %d characters", minSecretLength)
	}
	signer, err := ssh.ParsePrivateKey([]byte(hostKey))
	if err != nil {
		return nil, fmt.Errorf("SSH_HOST_KEY: %w", err)
	}
	ore := &oreClient{
		base:   strings.TrimRight(base, "/"),
		secret: []byte(secret),
		// No overall timeout: a clone may stream for minutes. ore must
		// start answering within ResponseHeaderTimeout, and the request is
		// cancelled when the SSH connection ends.
		http: &http.Client{Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			ResponseHeaderTimeout: 5 * time.Minute,
			IdleConnTimeout:       90 * time.Second,
			MaxIdleConnsPerHost:   16,
		}},
		now: time.Now,
	}
	s := &server{ore: ore, slots: make(chan struct{}, maxConnections)}
	s.config = &ssh.ServerConfig{
		ServerVersion:     "SSH-2.0-ore",
		MaxAuthTries:      6,
		PublicKeyCallback: s.checkKey,
	}
	s.config.AddHostKey(signer)
	return s, nil
}

// keyDigest is the key's SHA-256 in hex, as ore's catalog keys it.
func keyDigest(key ssh.PublicKey) string {
	sum := sha256.Sum256(key.Marshal())
	return hex.EncodeToString(sum[:])
}

func (s *server) checkKey(meta ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	digest := keyDigest(key)
	login, err := s.ore.whoami(ctx, digest)
	if err != nil {
		// The fingerprint, as ssh-keygen prints it, and ore's reason.
		log.Printf("ore-ssh: key refused fingerprint=%s reason=%q", ssh.FingerprintSHA256(key), err.Error())
		if !keyAnswer(err) {
			// ore did not answer about the key (unreachable, a rotated
			// secret, a skewed clock): say so, rather than letting the
			// client believe its key is unknown.
			return nil, &ssh.BannerError{
				Err:     errors.New("key lookup failed"),
				Message: lookupFailedBanner,
			}
		}
		return nil, errors.New("key not accepted")
	}
	return &ssh.Permissions{Extensions: map[string]string{"digest": digest, "login": login}}, nil
}

func (s *server) serve(listener net.Listener) error {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return err
		}
		select {
		case s.slots <- struct{}{}:
			go func() {
				defer func() { <-s.slots }()
				s.handle(conn)
			}()
		default:
			conn.Close()
		}
	}
}

func (s *server) handle(raw net.Conn) {
	defer raw.Close()
	conn := &idleConn{Conn: raw}
	_ = raw.SetDeadline(time.Now().Add(handshakeTimeout))
	sconn, channels, requests, err := ssh.NewServerConn(conn, s.config)
	if err != nil {
		return
	}
	defer sconn.Close()
	// From here on every read and write pushes the idle deadline on.
	conn.armed.Store(true)
	conn.touch()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_ = sconn.Wait()
		cancel()
	}()
	go ssh.DiscardRequests(requests)
	var wg sync.WaitGroup
	for incoming := range channels {
		if incoming.ChannelType() != "session" {
			_ = incoming.Reject(ssh.UnknownChannelType, "only sessions are served")
			continue
		}
		channel, chanRequests, err := incoming.Accept()
		if err != nil {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.session(ctx, sconn.Permissions, channel, chanRequests)
		}()
	}
	cancel()
	wg.Wait()
}

func exit(channel ssh.Channel, code uint32) {
	_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Code uint32 }{code}))
	_ = channel.Close()
}

func (s *server) session(ctx context.Context, perms *ssh.Permissions, channel ssh.Channel, requests <-chan *ssh.Request) {
	login := perms.Extensions["login"]
	protocol := ""
	for req := range requests {
		switch req.Type {
		case "env":
			var env struct{ Name, Value string }
			if ssh.Unmarshal(req.Payload, &env) == nil && env.Name == "GIT_PROTOCOL" {
				protocol = env.Value
				_ = req.Reply(true, nil)
				continue
			}
			_ = req.Reply(false, nil)
		case "pty-req":
			_ = req.Reply(true, nil)
		case "shell":
			_ = req.Reply(true, nil)
			fmt.Fprintf(channel.Stderr(), "Hi %s! You've authenticated, but ore does not provide shell access.\r\n", login)
			exit(channel, 1)
			go ssh.DiscardRequests(requests)
			return
		case "exec":
			var payload struct{ Command string }
			if ssh.Unmarshal(req.Payload, &payload) != nil {
				_ = req.Reply(false, nil)
				continue
			}
			_ = req.Reply(true, nil)
			go ssh.DiscardRequests(requests)
			code := s.exec(ctx, perms, protocol, payload.Command, channel)
			exit(channel, code)
			return
		default:
			_ = req.Reply(false, nil)
		}
	}
}

func (s *server) exec(ctx context.Context, perms *ssh.Permissions, protocol, command string, channel ssh.Channel) uint32 {
	login := perms.Extensions["login"]
	cmd, err := parseCommand(command)
	if err != nil {
		fmt.Fprintf(channel.Stderr(), "ore: %v\n", err)
		return 128
	}
	sess := &session{
		ore:      s.ore,
		digest:   perms.Extensions["digest"],
		protocol: protocol,
		stdin:    bufio.NewReaderSize(channel, maxPacket),
		stdout:   channel,
	}
	started := time.Now()
	err = sess.run(ctx, cmd)
	// The access line names the user and the service, never the
	// repository, as ore's own access lines do.
	outcome := "ok"
	if err != nil {
		outcome = "failed"
		fmt.Fprintf(channel.Stderr(), "ore: %v\n", err)
	}
	log.Printf("ore-ssh: login=%s service=%s outcome=%s duration=%s", login, cmd.service, outcome, time.Since(started).Round(time.Millisecond))
	if err != nil {
		return 128
	}
	return 0
}

// The banner a client sees when ore could not be asked about its key. The
// deploy's smoke test looks for "could not check" to tell this apart from
// an unknown key.
const lookupFailedBanner = "ore: could not check your key right now; try again shortly.\r\n"

// keyAnswer reports whether err is ore's answer about the key itself (an
// unknown, revoked or orphaned key), as opposed to a failure to ask.
func keyAnswer(err error) bool {
	var r *refusal
	if !errors.As(err, &r) || r.status != http.StatusUnauthorized {
		return false
	}
	switch r.reason {
	case "unknown SSH key", "SSH key belongs to a deleted user", "revoked SSH key":
		return true
	}
	return false
}
