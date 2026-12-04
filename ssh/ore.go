package main

// The gateway's client for ore: every request is signed for the key it
// speaks for, as src/ssh/gateway.ts checks.

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const scheme = "OreSSH"

type oreClient struct {
	base   string
	secret []byte
	http   *http.Client
	now    func() time.Time
}

// signature is the header value for one request (see src/ssh/gateway.ts);
// target is the path with its query, as sent.
func signature(secret []byte, digest string, seconds int64, method, target string) string {
	mac := hmac.New(sha256.New, secret)
	fmt.Fprintf(mac, "ore-ssh-v1\n%s\n%d\n%s\n%s", digest, seconds, strings.ToUpper(method), target)
	return fmt.Sprintf("%s %s.%d.%s", scheme, digest, seconds, hex.EncodeToString(mac.Sum(nil)))
}

func (o *oreClient) request(ctx context.Context, method, path, digest string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, o.base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", signature(o.secret, digest, o.now().Unix(), method, req.URL.RequestURI()))
	req.Header.Set("User-Agent", "ore-ssh-gateway")
	return req, nil
}

// refusal is ore's answer to a request it would not serve.
type refusal struct {
	status int
	reason string
}

func (r *refusal) Error() string { return r.reason }

// refused reads a non-2xx response's reason, which ore sends as JSON.
func refused(resp *http.Response) error {
	text, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	var body struct {
		Reason string `json:"reason"`
	}
	reason := strings.TrimSpace(string(text))
	if json.Unmarshal(text, &body) == nil && body.Reason != "" {
		reason = body.Reason
	}
	switch {
	case resp.StatusCode == http.StatusUnauthorized && reason == "":
		reason = "permission denied"
	case reason == "":
		reason = "ore answered " + strconv.Itoa(resp.StatusCode)
	}
	return &refusal{status: resp.StatusCode, reason: reason}
}

// whoami answers whose key this is, or an error if ore does not know it.
func (o *oreClient) whoami(ctx context.Context, digest string) (string, error) {
	req, err := o.request(ctx, http.MethodGet, "/api/ssh-gateway/whoami", digest, nil)
	if err != nil {
		return "", err
	}
	resp, err := o.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", refused(resp)
	}
	var body struct {
		Login string `json:"login"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&body); err != nil {
		return "", err
	}
	if body.Login == "" {
		return "", errors.New("ore named no user")
	}
	return body.Login, nil
}

// do sends a request and answers its body, or ore's refusal.
func (o *oreClient) do(req *http.Request) (io.ReadCloser, error) {
	resp, err := o.http.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		defer resp.Body.Close()
		return nil, refused(resp)
	}
	return resp.Body, nil
}
