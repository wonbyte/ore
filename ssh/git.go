package main

// Git over SSH, replayed over ore's smart HTTP.
//
// Over SSH, git speaks one long conversation; over HTTP, each request
// stands alone. The two meet where git's own protocol already has request
// boundaries:
//
//   fetch (git-upload-pack)  protocol version 2 only: the capability
//       advertisement is the GET of info/refs, and each command the client
//       sends (ending in a flush packet) is one POST.
//   push (git-receive-pack)  the ref advertisement is the GET; the
//       commands, any push options and the pack are one POST, whose answer
//       is the status report.
//
// Version 0 fetches would need the HTTP side's multi-round negotiation
// replayed by hand; git has defaulted to version 2 since 2.26, so they are
// refused with how to switch.

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

const (
	uploadPack  = "git-upload-pack"
	receivePack = "git-receive-pack"
	maxPacket   = 65520
	zeroID      = "0000000000000000000000000000000000000000"
	zeroID256   = "0000000000000000000000000000000000000000000000000000000000000000"
)

type gitCommand struct {
	service string
	owner   string
	name    string
}

var (
	commandPattern = regexp.MustCompile(`^(git-upload-pack|git-receive-pack|git upload-pack|git receive-pack) +(.+)$`)
	pathPattern    = regexp.MustCompile(`^/?([A-Za-z0-9][A-Za-z0-9._-]*)/([A-Za-z0-9._-]+?)(?:\.git)?/?$`)
)

// parseCommand reads the command git runs on the server, such as
// "git-upload-pack 'owner/name.git'".
func parseCommand(line string) (gitCommand, error) {
	match := commandPattern.FindStringSubmatch(strings.TrimSpace(line))
	if match == nil {
		return gitCommand{}, errors.New("ore serves git only: git-upload-pack or git-receive-pack")
	}
	service := strings.Replace(match[1], " ", "-", 1)
	path := match[2]
	if len(path) >= 2 && (path[0] == '\'' || path[0] == '"') && path[len(path)-1] == path[0] {
		path = path[1 : len(path)-1]
	}
	parts := pathPattern.FindStringSubmatch(path)
	if parts == nil || parts[2] == "." || parts[2] == ".." {
		return gitCommand{}, fmt.Errorf("not a repository path: %q (use owner/name.git)", path)
	}
	return gitCommand{service: service, owner: parts[1], name: parts[2]}, nil
}

func (c gitCommand) path(suffix string) string {
	return "/" + c.owner + "/" + c.name + ".git" + suffix
}

// packet is one pkt-line as read: its whole encoding, length prefix
// included, and its payload. Flush (0000), delim (0001) and response-end
// (0002) have no payload.
type packet struct {
	raw     []byte
	payload []byte
	special int // -1 for data, else 0, 1 or 2
}

func readPacket(r *bufio.Reader) (packet, error) {
	head := make([]byte, 4)
	if _, err := io.ReadFull(r, head); err != nil {
		return packet{}, err
	}
	n, err := strconv.ParseUint(string(head), 16, 16)
	if err != nil {
		return packet{}, fmt.Errorf("bad pkt-line length %q", head)
	}
	if n < 4 {
		if n == 3 {
			return packet{}, errors.New("bad pkt-line length 0003")
		}
		return packet{raw: head, special: int(n)}, nil
	}
	if n > maxPacket {
		return packet{}, fmt.Errorf("pkt-line too long (%d)", n)
	}
	raw := make([]byte, n)
	copy(raw, head)
	if _, err := io.ReadFull(r, raw[4:]); err != nil {
		return packet{}, err
	}
	return packet{raw: raw, payload: raw[4:], special: -1}, nil
}

// readUntilFlush reads packets up to and including a flush. The bool is
// false when the client ended the stream before sending anything.
func readUntilFlush(r *bufio.Reader, limit int) ([]packet, bool, error) {
	var packets []packet
	size := 0
	for {
		p, err := readPacket(r)
		if err == io.EOF && len(packets) == 0 {
			return nil, false, nil
		}
		if err != nil {
			return nil, false, err
		}
		packets = append(packets, p)
		size += len(p.raw)
		if size > limit {
			return nil, false, errors.New("request too large")
		}
		if p.special == 0 {
			return packets, true, nil
		}
	}
}

func joinPackets(packets []packet) []byte {
	var b bytes.Buffer
	for _, p := range packets {
		b.Write(p.raw)
	}
	return b.Bytes()
}

// skipServiceHeader drops the "# service=..." packet and its flush that
// smart HTTP puts before an advertisement; SSH has neither.
func skipServiceHeader(r *bufio.Reader) error {
	peek, err := r.Peek(4)
	if err != nil {
		return err
	}
	if string(peek) == "0000" {
		return nil
	}
	n, err := strconv.ParseUint(string(peek), 16, 16)
	if err != nil || n < 4 {
		return nil
	}
	head, err := r.Peek(int(n))
	if err != nil || !bytes.HasPrefix(head[4:], []byte("# service=")) {
		return nil
	}
	if _, err := r.Discard(int(n)); err != nil {
		return err
	}
	flush, err := readPacket(r)
	if err != nil {
		return err
	}
	if flush.special != 0 {
		return errors.New("service header not followed by a flush")
	}
	return nil
}

// session is one exec: the client's stdin and stdout and the key's owner.
type session struct {
	ore      *oreClient
	digest   string
	protocol string // the client's GIT_PROTOCOL, if it sent one
	stdin    *bufio.Reader
	stdout   io.Writer
}

func (s *session) advertisement(ctx context.Context, cmd gitCommand) error {
	req, err := s.ore.request(ctx, http.MethodGet, cmd.path("/info/refs?service="+cmd.service), s.digest, nil)
	if err != nil {
		return err
	}
	if cmd.service == uploadPack {
		req.Header.Set("Git-Protocol", "version=2")
	}
	body, err := s.ore.do(req)
	if err != nil {
		return err
	}
	defer body.Close()
	r := bufio.NewReaderSize(body, maxPacket)
	if err := skipServiceHeader(r); err != nil {
		return err
	}
	_, err = io.Copy(s.stdout, r)
	return err
}

func (s *session) post(ctx context.Context, cmd gitCommand, body io.Reader) error {
	req, err := s.ore.request(ctx, http.MethodPost, cmd.path("/"+cmd.service), s.digest, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-"+cmd.service+"-request")
	req.Header.Set("Accept", "application/x-"+cmd.service+"-result")
	if cmd.service == uploadPack {
		req.Header.Set("Git-Protocol", "version=2")
	}
	answer, err := s.ore.do(req)
	if err != nil {
		return err
	}
	defer answer.Close()
	_, err = io.Copy(s.stdout, answer)
	return err
}

func wantsV2(protocol string) bool {
	for _, field := range strings.Split(protocol, ":") {
		if field == "version=2" {
			return true
		}
	}
	return false
}

var errNeedV2 = errors.New("ore's SSH gateway fetches with git protocol version 2: run `git config --global protocol.version 2` (current git uses it by default)")

func (s *session) uploadPack(ctx context.Context, cmd gitCommand) error {
	if !wantsV2(s.protocol) {
		return errNeedV2
	}
	if err := s.advertisement(ctx, cmd); err != nil {
		return err
	}
	for {
		packets, ok, err := readUntilFlush(s.stdin, 16<<20)
		if err != nil {
			return err
		}
		// The client is done: it closed the stream, or sent a lone flush.
		if !ok || len(packets) == 1 {
			return nil
		}
		if err := s.post(ctx, cmd, bytes.NewReader(joinPackets(packets))); err != nil {
			return err
		}
	}
}

func (s *session) receivePack(ctx context.Context, cmd gitCommand) error {
	if err := s.advertisement(ctx, cmd); err != nil {
		return err
	}
	commands, ok, err := readUntilFlush(s.stdin, 16<<20)
	if err != nil {
		return err
	}
	// A lone flush, or nothing: nothing to push.
	if !ok || len(commands) == 1 {
		return nil
	}
	request := commands
	needPack := false
	pushOptions := false
	first := true
	for _, p := range commands {
		if p.special != -1 {
			continue
		}
		line := strings.TrimSuffix(string(p.payload), "\n")
		// A shallow clone names its shallow commits before the commands.
		if strings.HasPrefix(line, "shallow ") {
			continue
		}
		if first {
			first = false
			if nul := strings.IndexByte(line, 0); nul >= 0 {
				for _, capability := range strings.Fields(line[nul+1:]) {
					if capability == "push-options" {
						pushOptions = true
					}
				}
				line = line[:nul]
			}
			// A push certificate's lines are not commands.
			if strings.HasPrefix(line, "push-cert") {
				return errors.New("signed pushes are not supported over SSH")
			}
		}
		fields := strings.Fields(line)
		// "<old> <new> <ref>": a pack follows unless every update deletes.
		if len(fields) == 3 && fields[1] != zeroID && fields[1] != zeroID256 {
			needPack = true
		}
	}
	if pushOptions {
		options, ok, err := readUntilFlush(s.stdin, 1<<20)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("push options ended early")
		}
		request = append(request, options...)
	}
	var body io.Reader = bytes.NewReader(joinPackets(request))
	if needPack {
		// The pack runs to the end of the client's stream.
		body = io.MultiReader(body, s.stdin)
	}
	return s.post(ctx, cmd, body)
}

func (s *session) run(ctx context.Context, cmd gitCommand) error {
	switch cmd.service {
	case uploadPack:
		return s.uploadPack(ctx, cmd)
	case receivePack:
		return s.receivePack(ctx, cmd)
	}
	return errors.New("unknown service")
}
