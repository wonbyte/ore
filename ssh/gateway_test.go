package main

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestSignatureMatchesTheWorker(t *testing.T) {
	// The same vector is checked in test/sshgateway.test.ts.
	got := signature([]byte(strings.Repeat("s", 32)), strings.Repeat("ab", 32), 1700000000, "get", "/api/ssh-gateway/whoami")
	want := "OreSSH " + strings.Repeat("ab", 32) + ".1700000000.2120a8aa105dfd3c1fd69bb7a8b58d0064a02485d5637e2d57f971a6716f3f61"
	if got != want {
		t.Fatalf("signature = %s, want %s", got, want)
	}
}

func TestParseCommand(t *testing.T) {
	good := map[string]gitCommand{
		"git-upload-pack 'alice/hello.git'":   {uploadPack, "alice", "hello"},
		"git-receive-pack '/alice/hello.git'": {receivePack, "alice", "hello"},
		"git upload-pack alice/hello":         {uploadPack, "alice", "hello"},
		`git-upload-pack "alice/my.repo.git"`: {uploadPack, "alice", "my.repo"},
		"git-receive-pack 'alice/hello.git/'": {receivePack, "alice", "hello"},
	}
	for line, want := range good {
		got, err := parseCommand(line)
		if err != nil || got != want {
			t.Errorf("parseCommand(%q) = %+v, %v; want %+v", line, got, err, want)
		}
	}
	for _, line := range []string{
		"ls",
		"git-upload-archive 'alice/hello.git'",
		"git-upload-pack 'alice/../etc/passwd'",
		"git-upload-pack 'hello.git'",
		"git-upload-pack 'alice/hello.git'; rm -rf /",
		"git-upload-pack 'alice/..'",
		"git-upload-pack '../alice/hello'",
	} {
		if _, err := parseCommand(line); err == nil {
			t.Errorf("parseCommand(%q) accepted", line)
		}
	}
}

func pkt(s string) string {
	return strings.ToLower(strings.TrimSpace(strings.Repeat("0", 4-len(hex4(len(s)+4)))+hex4(len(s)+4))) + s
}

func hex4(n int) string {
	const digits = "0123456789abcdef"
	out := ""
	for n > 0 {
		out = string(digits[n%16]) + out
		n /= 16
	}
	return out
}

func TestSkipServiceHeader(t *testing.T) {
	body := pkt("# service=git-upload-pack\n") + "0000" + pkt("version 2\n") + "0000"
	r := bufio.NewReader(strings.NewReader(body))
	if err := skipServiceHeader(r); err != nil {
		t.Fatal(err)
	}
	rest, _ := io.ReadAll(r)
	if string(rest) != pkt("version 2\n")+"0000" {
		t.Fatalf("rest = %q", rest)
	}
	// Without a header, nothing is dropped.
	r = bufio.NewReader(strings.NewReader(pkt("version 2\n") + "0000"))
	if err := skipServiceHeader(r); err != nil {
		t.Fatal(err)
	}
	rest, _ = io.ReadAll(r)
	if string(rest) != pkt("version 2\n")+"0000" {
		t.Fatalf("rest = %q", rest)
	}
}

func TestReadPacketRefusesBadLengths(t *testing.T) {
	for _, input := range []string{"0003", "zzzz", "fff0" + strings.Repeat("x", 10), "000a12"} {
		if _, err := readPacket(bufio.NewReader(strings.NewReader(input))); err == nil {
			t.Errorf("readPacket(%q) accepted", input)
		}
	}
}

// fakeOre stands in for ore's smart HTTP: it checks each request's
// signature with the shared secret and records what it was sent.
type fakeOre struct {
	secret  []byte
	digest  string
	mu      sync.Mutex
	posts   map[string][]byte
	refusal int
	whoamis int
}

func (f *fakeOre) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/api/ssh-gateway/whoami" {
		f.mu.Lock()
		f.whoamis++
		f.mu.Unlock()
	}
	auth := r.Header.Get("Authorization")
	parts := strings.Split(strings.TrimPrefix(auth, "OreSSH "), ".")
	if len(parts) != 3 || parts[0] != f.digest {
		http.Error(w, `{"reason":"unknown SSH key"}`, http.StatusUnauthorized)
		return
	}
	var seconds int64
	for _, c := range parts[1] {
		seconds = seconds*10 + int64(c-'0')
	}
	if signature(f.secret, parts[0], seconds, r.Method, r.URL.RequestURI()) != auth {
		http.Error(w, `{"reason":"invalid gateway credential"}`, http.StatusUnauthorized)
		return
	}
	switch {
	case r.URL.Path == "/api/ssh-gateway/whoami":
		_, _ = io.WriteString(w, `{"login":"alice"}`)
	case f.refusal != 0:
		w.WriteHeader(f.refusal)
		_, _ = io.WriteString(w, `{"error":"not_found","reason":"repository not found"}`)
	case r.URL.Path == "/alice/hello.git/info/refs":
		service := r.URL.Query().Get("service")
		_, _ = io.WriteString(w, pkt("# service="+service+"\n")+"0000")
		if service == uploadPack {
			if r.Header.Get("Git-Protocol") != "version=2" {
				http.Error(w, "v2 expected", http.StatusBadRequest)
				return
			}
			_, _ = io.WriteString(w, pkt("version 2\n")+pkt("ls-refs\n")+"0000")
		} else {
			_, _ = io.WriteString(w, pkt(strings.Repeat("0", 40)+" capabilities^{}\x00report-status push-options\n")+"0000")
		}
	case r.Method == http.MethodPost:
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.posts[r.URL.Path] = append(f.posts[r.URL.Path], body...)
		f.mu.Unlock()
		if strings.HasSuffix(r.URL.Path, receivePack) {
			_, _ = io.WriteString(w, pkt("unpack ok\n")+pkt("ok refs/heads/main\n")+"0000")
		} else {
			_, _ = io.WriteString(w, pkt("abc refs/heads/main\n")+"0000")
		}
	default:
		http.NotFound(w, r)
	}
}

type harness struct {
	addr   string
	ore    *fakeOre
	client *ssh.ClientConfig
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	_, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	block, err := ssh.MarshalPrivateKey(hostPriv, "")
	if err != nil {
		t.Fatal(err)
	}
	_, userPriv, _ := ed25519.GenerateKey(rand.Reader)
	userSigner, _ := ssh.NewSignerFromKey(userPriv)
	secret := strings.Repeat("k", 40)
	ore := &fakeOre{secret: []byte(secret), digest: keyDigest(userSigner.PublicKey()), posts: map[string][]byte{}}
	web := httptest.NewServer(ore)
	t.Cleanup(web.Close)
	srv, err := newServer(web.URL, secret, string(pem.EncodeToMemory(block)))
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() { _ = srv.serve(listener) }()
	return &harness{
		addr: listener.Addr().String(),
		ore:  ore,
		client: &ssh.ClientConfig{
			User:            "git",
			Auth:            []ssh.AuthMethod{ssh.PublicKeys(userSigner)},
			HostKeyCallback: ssh.InsecureIgnoreHostKey(),
			Timeout:         5 * time.Second,
		},
	}
}

// run execs a command with the given stdin and answers its output and exit
// status.
func (h *harness) run(t *testing.T, env map[string]string, command, stdin string) (string, string, int) {
	t.Helper()
	client, err := ssh.Dial("tcp", h.addr, h.client)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	session, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range env {
		if err := session.Setenv(k, v); err != nil {
			t.Fatal(err)
		}
	}
	var stdout, stderr bytes.Buffer
	session.Stdout = &stdout
	session.Stderr = &stderr
	session.Stdin = strings.NewReader(stdin)
	err = session.Run(command)
	code := 0
	if exitErr, ok := err.(*ssh.ExitError); ok {
		code = exitErr.ExitStatus()
	} else if err != nil {
		t.Fatal(err)
	}
	return stdout.String(), stderr.String(), code
}

var v2 = map[string]string{"GIT_PROTOCOL": "version=2"}

func TestFetchOverSSH(t *testing.T) {
	h := newHarness(t)
	request := pkt("command=ls-refs\n") + "0001" + pkt("peel\n") + "0000"
	out, errOut, code := h.run(t, v2, "git-upload-pack 'alice/hello.git'", request+"0000")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, errOut)
	}
	want := pkt("version 2\n") + pkt("ls-refs\n") + "0000" + pkt("abc refs/heads/main\n") + "0000"
	if out != want {
		t.Fatalf("stdout = %q, want %q", out, want)
	}
	if got := string(h.ore.posts["/alice/hello.git/git-upload-pack"]); got != request {
		t.Fatalf("posted %q, want %q", got, request)
	}
}

func TestFetchNeedsProtocolV2(t *testing.T) {
	h := newHarness(t)
	_, errOut, code := h.run(t, nil, "git-upload-pack 'alice/hello.git'", "")
	if code == 0 || !strings.Contains(errOut, "protocol version 2") {
		t.Fatalf("exit %d, stderr %q", code, errOut)
	}
}

func TestPushOverSSH(t *testing.T) {
	h := newHarness(t)
	commands := pkt(strings.Repeat("0", 40)+" "+strings.Repeat("1", 40)+" refs/heads/main\x00report-status push-options\n") + "0000"
	options := pkt("ci.skip\n") + "0000"
	pack := "PACK\x00\x00\x00\x02\x00\x00\x00\x00rest-of-pack"
	out, errOut, code := h.run(t, nil, "git-receive-pack 'alice/hello.git'", commands+options+pack)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, errOut)
	}
	if !strings.Contains(out, "unpack ok") || !strings.Contains(out, "report-status") {
		t.Fatalf("stdout = %q", out)
	}
	if strings.Contains(out, "# service=") {
		t.Fatalf("service header was not dropped: %q", out)
	}
	if got := string(h.ore.posts["/alice/hello.git/git-receive-pack"]); got != commands+options+pack {
		t.Fatalf("posted %q", got)
	}
}

func TestDeleteOnlyPushSendsNoPack(t *testing.T) {
	h := newHarness(t)
	// The client sends no pack and need not close its side: the gateway
	// must not wait for one.
	client, err := ssh.Dial("tcp", h.addr, h.client)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	session, _ := client.NewSession()
	stdin, _ := session.StdinPipe()
	var stdout bytes.Buffer
	session.Stdout = &stdout
	if err := session.Start("git-receive-pack 'alice/hello.git'"); err != nil {
		t.Fatal(err)
	}
	commands := pkt(strings.Repeat("1", 40)+" "+strings.Repeat("0", 40)+" refs/heads/gone\x00report-status\n") + "0000"
	_, _ = io.WriteString(stdin, commands)
	done := make(chan error, 1)
	go func() { done <- session.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the gateway waited for a pack after a delete-only push")
	}
	if got := string(h.ore.posts["/alice/hello.git/git-receive-pack"]); got != commands {
		t.Fatalf("posted %q", got)
	}
}

func TestRefusalsReachTheClient(t *testing.T) {
	h := newHarness(t)
	h.ore.refusal = http.StatusNotFound
	_, errOut, code := h.run(t, v2, "git-upload-pack 'alice/hello.git'", "")
	if code != 128 || !strings.Contains(errOut, "ore: repository not found") {
		t.Fatalf("exit %d, stderr %q", code, errOut)
	}
	_, errOut, code = h.run(t, nil, "rm -rf /", "")
	if code != 128 || !strings.Contains(errOut, "ore serves git only") {
		t.Fatalf("exit %d, stderr %q", code, errOut)
	}
}

func TestShellGreetsByName(t *testing.T) {
	h := newHarness(t)
	client, err := ssh.Dial("tcp", h.addr, h.client)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	session, _ := client.NewSession()
	var stderr bytes.Buffer
	session.Stderr = &stderr
	if err := session.Shell(); err != nil {
		t.Fatal(err)
	}
	err = session.Wait()
	if exitErr, ok := err.(*ssh.ExitError); !ok || exitErr.ExitStatus() != 1 {
		t.Fatalf("err = %v", err)
	}
	if !strings.Contains(stderr.String(), "Hi alice!") {
		t.Fatalf("stderr = %q", stderr.String())
	}
}

func TestUnknownKeyIsRefused(t *testing.T) {
	h := newHarness(t)
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(other)
	config := *h.client
	config.Auth = []ssh.AuthMethod{ssh.PublicKeys(signer)}
	if _, err := ssh.Dial("tcp", h.addr, &config); err == nil {
		t.Fatal("an unknown key was accepted")
	}
}

func TestConfigurationIsChecked(t *testing.T) {
	if _, err := newServer("", strings.Repeat("k", 40), ""); err == nil {
		t.Error("no ORE_URL accepted")
	}
	if _, err := newServer("http://ore", "short", ""); err == nil {
		t.Error("short secret accepted")
	}
	if _, err := newServer("http://ore", strings.Repeat("k", 40), "not a key"); err == nil {
		t.Error("bad host key accepted")
	}
}

func TestShallowDeleteOnlyPushSendsNoPack(t *testing.T) {
	h := newHarness(t)
	client, err := ssh.Dial("tcp", h.addr, h.client)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	session, _ := client.NewSession()
	stdin, _ := session.StdinPipe()
	var stdout bytes.Buffer
	session.Stdout = &stdout
	if err := session.Start("git-receive-pack 'alice/hello.git'"); err != nil {
		t.Fatal(err)
	}
	// A shallow clone names its shallow commit first; the capabilities
	// ride on the first command after it.
	commands := pkt("shallow "+strings.Repeat("2", 40)) +
		pkt(strings.Repeat("1", 40)+" "+strings.Repeat("0", 40)+" refs/heads/gone\x00report-status push-options\n") + "0000"
	options := pkt("ci.skip\n") + "0000"
	_, _ = io.WriteString(stdin, commands+options)
	done := make(chan error, 1)
	go func() { done <- session.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the gateway waited for a pack after a shallow delete-only push")
	}
	if got := string(h.ore.posts["/alice/hello.git/git-receive-pack"]); got != commands+options {
		t.Fatalf("posted %q", got)
	}
}

func TestSilentConnectionsAreDropped(t *testing.T) {
	saved := handshakeTimeout
	handshakeTimeout = 200 * time.Millisecond
	defer func() { handshakeTimeout = saved }()
	h := newHarness(t)
	conn, err := net.Dial("tcp", h.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	// The server sends its version line, then nothing; the connection must
	// close once the handshake deadline passes.
	_, err = io.ReadAll(conn)
	if ne, ok := err.(net.Error); ok && ne.Timeout() {
		t.Fatal("a silent connection was kept open past the handshake deadline")
	}
}

func TestSignatureCoversTheQuery(t *testing.T) {
	secret := []byte(strings.Repeat("s", 32))
	digest := strings.Repeat("ab", 32)
	a := signature(secret, digest, 1, "GET", "/a/b.git/info/refs?service=git-upload-pack")
	b := signature(secret, digest, 1, "GET", "/a/b.git/info/refs?service=git-receive-pack")
	if a == b {
		t.Fatal("the query is not signed")
	}
}

func TestKeyAnswerTellsAnUnknownKeyFromAFailedLookup(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{&refusal{status: http.StatusUnauthorized, reason: "unknown SSH key"}, true},
		{&refusal{status: http.StatusUnauthorized, reason: "revoked SSH key"}, true},
		{&refusal{status: http.StatusUnauthorized, reason: "SSH key belongs to a deleted user"}, true},
		{&refusal{status: http.StatusUnauthorized, reason: "invalid gateway credential"}, false},
		{&refusal{status: http.StatusUnauthorized, reason: "expired gateway credential"}, false},
		{&refusal{status: http.StatusInternalServerError, reason: "unknown SSH key"}, false},
		{errors.New("dial tcp: connection refused"), false},
	} {
		if got := keyAnswer(tc.err); got != tc.want {
			t.Errorf("keyAnswer(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}

func TestAFailedLookupSendsABanner(t *testing.T) {
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(broken.Close)
	_, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	block, err := ssh.MarshalPrivateKey(hostPriv, "")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := newServer(broken.URL, strings.Repeat("k", 40), string(pem.EncodeToMemory(block)))
	if err != nil {
		t.Fatal(err)
	}
	_, userPriv, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(userPriv)
	_, err = srv.checkKey(nil, signer.PublicKey())
	var banner *ssh.BannerError
	if !errors.As(err, &banner) || !strings.Contains(banner.Message, "could not check") {
		t.Fatalf("checkKey error = %v, want a banner saying the key could not be checked", err)
	}
}

// cannotSign offers a public key whose private key it does not hold, as
// an attacker who knows only someone's published public key would.
type cannotSign struct{ ssh.AlgorithmSigner }

func (cannotSign) Sign(io.Reader, []byte) (*ssh.Signature, error) {
	return nil, errors.New("no private key")
}

func (cannotSign) SignWithAlgorithm(io.Reader, []byte, string) (*ssh.Signature, error) {
	return nil, errors.New("no private key")
}

func TestOreIsNotAskedAboutAnOfferedKeyUntilItsSignatureVerifies(t *testing.T) {
	h := newHarness(t)
	// A key ore knows, offered without its private key: the offer gets
	// as far as the signature and no further.
	_, userPriv, _ := ed25519.GenerateKey(rand.Reader)
	holder, _ := ssh.NewSignerFromKey(userPriv)
	h.ore.digest = keyDigest(holder.PublicKey())
	config := *h.client
	config.Auth = []ssh.AuthMethod{ssh.PublicKeys(cannotSign{holder.(ssh.AlgorithmSigner)})}
	if _, err := ssh.Dial("tcp", h.addr, &config); err == nil {
		t.Fatal("a key offered without its private key was accepted")
	}
	h.ore.mu.Lock()
	asked := h.ore.whoamis
	h.ore.mu.Unlock()
	if asked != 0 {
		t.Fatalf("ore was asked %d times about a key whose holder never signed", asked)
	}
	// The holder of the key signs, and ore is asked once.
	config.Auth = []ssh.AuthMethod{ssh.PublicKeys(holder)}
	client, err := ssh.Dial("tcp", h.addr, &config)
	if err != nil {
		t.Fatal(err)
	}
	client.Close()
	h.ore.mu.Lock()
	asked = h.ore.whoamis
	h.ore.mu.Unlock()
	if asked != 1 {
		t.Fatalf("ore was asked %d times after a verified signature, want 1", asked)
	}
}

func TestSessionsPerConnectionAreBounded(t *testing.T) {
	h := newHarness(t)
	client, err := ssh.Dial("tcp", h.addr, h.client)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	var sessions []*ssh.Session
	for i := 0; i < maxSessionsPerConn; i++ {
		session, err := client.NewSession()
		if err != nil {
			t.Fatalf("session %d: %v", i+1, err)
		}
		sessions = append(sessions, session)
	}
	var refused *ssh.OpenChannelError
	if _, err := client.NewSession(); !errors.As(err, &refused) || refused.Reason != ssh.ResourceShortage {
		t.Fatalf("session %d: err = %v, want a resource-shortage refusal", maxSessionsPerConn+1, err)
	}
	// A closed session frees its place.
	_ = sessions[0].Close()
	deadline := time.Now().Add(5 * time.Second)
	for {
		session, err := client.NewSession()
		if err == nil {
			session.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no session after one closed: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
