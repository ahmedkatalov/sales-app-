package main

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"strings"
	"testing"
)

const testVLESS = "vless://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@vpn.example:443"

func TestAIVPNKeyFormats(t *testing.T) {
	realityKey := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for _, key := range []string{
		"http://cashier:test-proxy-secret@vpn.example:8123",
		"https://vpn.example:443",
		"socks5://vpn.example",
		"socks5h://vpn.example:1080",
		"https://vpn.example/subscription?token=test-subscription-secret",
		testVLESS + "?type=raw&security=reality&sni=server.example&pbk=" + realityKey + "&sid=2f&flow=xtls-rprx-vision",
		testVLESS + "?type=ws&security=tls&path=%2Fproxy",
		testVLESS + "?type=grpc&security=tls&serviceName=okvion",
		testVLESS + "?type=xhttp&security=tls&path=%2Fproxy%3Fv%3D1&mode=packet-up",
	} {
		if err := validateAIVPNKey(key); err != nil {
			t.Fatalf("valid test key of scheme %q failed: %v", strings.Split(key, ":")[0], err)
		}
	}
	for _, key := range []string{
		"",
		"http://cashier:test-proxy-secret@127.0.0.1:444",
		"https://169.254.169.254/latest/metadata",
		"socks5h://[::ffff:192.168.1.101]:1080",
		"socks5://localhost:1080",
		"http://vpn.example:99999",
		"http://vpn.example:0",
		"https://cashier:test-subscription-secret@vpn.example/subscription",
		"https://vpn.example/subscription#test-subscription-secret",
		"http://vpn.example/test-subscription-secret",
		"socks5://cashier:test-proxy-secret%0A@vpn.example",
		"ss://test-proxy-secret@vpn.example",
		testVLESS + "?type=quic",
		testVLESS + "?type=raw&security=reality&pbk=test-proxy-secret",
		testVLESS + "?type=xhttp&security=tls&extra=%7B%22downloadSettings%22%3A%7B%7D%7D",
		testVLESS + "?type=xhttp&security=reality&pbk=" + realityKey,
	} {
		err := validateAIVPNKey(key)
		var safe *aiVPNError
		if !errors.As(err, &safe) || strings.Contains(err.Error(), "test-proxy-secret") || strings.Contains(err.Error(), "test-subscription-secret") {
			t.Fatal("expected a sanitized, typed error for an invalid VPN key")
		}
	}
}

func TestAIVPNPublicIP(t *testing.T) {
	for _, public := range []string{"1.1.1.1", "2001:4860:4860::8888", "::ffff:1.1.1.1"} {
		if ip, err := resolveAIVPNIP(context.Background(), public); err != nil || ip == "" {
			t.Errorf("unexpected rejection of public IP %s", public)
		}
	}
	for _, restricted := range []string{
		"0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "192.168.0.1",
		"198.18.0.1", "192.0.2.1", "224.0.1.1", "::", "::1", "::ffff:10.0.0.1", "fe80::1",
		"fc00::1", "2002:7f00:1::", "64:ff9b::a00:1", "2001:db8::1",
	} {
		if isPublicAIVPNIP(netip.MustParseAddr(restricted)) {
			t.Errorf("restricted IP accepted: %s", restricted)
		}
		if _, err := resolveAIVPNIP(context.Background(), restricted); !errors.Is(err, errAIVPNPublicIP) {
			t.Errorf("restricted literal should fail before DNS: %s", restricted)
		}
	}
}

func TestAIVPNSubscriptionRoutes(t *testing.T) {
	contents := []byte("ss://unsupported\r\nhttp://127.0.0.1:80\nhttps://vpn.example/next-subscription\n" +
		testVLESS + "#main\n" + testVLESS + "#main\n\nsocks5://vpn.example:1080\n")
	for _, payload := range [][]byte{
		contents, []byte(base64.StdEncoding.EncodeToString(contents)), []byte(base64.RawURLEncoding.EncodeToString(contents)),
	} {
		routes := aiVPNSubscriptionRoutes(payload)
		if len(routes) != 2 || routes[0].vless == nil || routes[1].url.Scheme != "socks5" {
			t.Fatal("could not load and de-duplicate valid routes from subscription")
		}
	}
}

func TestAIVPNHTTPSOnlyAndResponseLimit(t *testing.T) {
	tr, err := newAIVPNTransport("https://vpn.example/subscription?token=test-secret", 12)
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"http://provider.example", "https://127.0.0.1", "https://cashier:test-secret@provider.example"} {
		raw := &trackingAIVPNBody{Reader: strings.NewReader("payload")}
		req, err := http.NewRequest(http.MethodPost, target, raw)
		if err != nil {
			t.Fatal(err)
		}
		// The address is rejected without resolving or contacting the configured VPN.
		_, err = tr.RoundTrip(req)
		var vpnErr *aiVPNError
		if !errors.As(err, &vpnErr) || strings.Contains(err.Error(), "test-secret") || raw.closed != 1 {
			t.Fatal("unsafe upstream was not rejected and cleaned up")
		}
	}

	cleanup := 0
	raw := &trackingAIVPNBody{Reader: strings.NewReader("123456")}
	body := &aiVPNResponseBody{ReadCloser: raw, cleanup: func() { cleanup++ }, remaining: 4}
	result, err := io.ReadAll(body)
	if !errors.Is(err, errAIVPNLargeReply) || string(result) != "1234" || cleanup != 1 || raw.closed != 1 {
		t.Fatal("excess response was not bounded and cleaned up")
	}
	_ = body.Close()
	if cleanup != 1 || raw.closed != 1 {
		t.Fatal("closing a response again must not close its route twice")
	}
}

func TestAIVPNRetriesConnectionWithFreshBody(t *testing.T) {
	const payload = `{"model":"test","input":"coffee"}`
	req, err := http.NewRequest(http.MethodPost, "https://provider.example", strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	attempts, closed := 0, 0
	open := func(_ context.Context, _ context.Context, _ aiVPNRoute) (http.RoundTripper, func(), error) {
		tunnel := fakeAIVPNTransport(func(attempt *http.Request) (*http.Response, error) {
			attempts++
			data, err := io.ReadAll(attempt.Body)
			_ = attempt.Body.Close()
			if err != nil || string(data) != payload {
				t.Fatal("each attempt must get a complete request body")
			}
			if attempts == 1 {
				return nil, errors.New("test proxy could not connect")
			}
			httptrace.ContextClientTrace(attempt.Context()).GotConn(httptrace.GotConnInfo{})
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("reply"))}, nil
		})
		return tunnel, func() { closed++ }, nil
	}
	resp, err := roundTripAIVPNRoutes(req, make([]aiVPNRoute, 2), open)
	if err != nil {
		t.Fatal(err)
	}
	if attempts != 2 || closed != 1 {
		t.Fatalf("unexpected attempts and cleanup before reading: %d, %d", attempts, closed)
	}
	reply, err := io.ReadAll(resp.Body)
	if err != nil || string(reply) != "reply" || closed != 2 {
		t.Fatal("successful route must stay open until reading finishes")
	}
}

func TestAIVPNRetryLimits(t *testing.T) {
	for _, scenario := range []struct {
		name          string
		connected     bool
		wroteHeaders  bool
		hasResponse   bool
		noBodyFactory bool
		wantAttempts  int
	}{
		{name: "three connection failures", wantAttempts: 3},
		{name: "connection established", connected: true, wantAttempts: 1},
		{name: "headers sent", wroteHeaders: true, wantAttempts: 1},
		{name: "partial response", hasResponse: true, wantAttempts: 1},
		{name: "body not replayable", noBodyFactory: true, wantAttempts: 1},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodPost, "https://provider.example", strings.NewReader("payload"))
			if err != nil {
				t.Fatal(err)
			}
			if scenario.noBodyFactory {
				req.GetBody = nil
			}
			attempts, closed := 0, 0
			var reply *trackingAIVPNBody
			open := func(_ context.Context, _ context.Context, _ aiVPNRoute) (http.RoundTripper, func(), error) {
				tunnel := fakeAIVPNTransport(func(attempt *http.Request) (*http.Response, error) {
					attempts++
					_ = attempt.Body.Close()
					trace := httptrace.ContextClientTrace(attempt.Context())
					if scenario.connected {
						trace.GotConn(httptrace.GotConnInfo{})
					}
					if scenario.wroteHeaders {
						trace.WroteHeaders()
					}
					var resp *http.Response
					if scenario.hasResponse {
						reply = &trackingAIVPNBody{Reader: strings.NewReader("reply")}
						resp = &http.Response{StatusCode: 200, Body: reply}
					}
					return resp, errors.New("test route failure")
				})
				return tunnel, func() { closed++ }, nil
			}
			_, err = roundTripAIVPNRoutes(req, make([]aiVPNRoute, 5), open)
			if !errors.Is(err, errAIVPNConnect) || attempts != scenario.wantAttempts || closed != attempts {
				t.Fatalf("err %v, %d attempts, %d closed routes", err, attempts, closed)
			}
			if reply != nil && reply.closed != 1 {
				t.Fatal("partial response must be closed")
			}
		})
	}
}

type fakeAIVPNTransport func(*http.Request) (*http.Response, error)

func (f fakeAIVPNTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

type trackingAIVPNBody struct {
	io.Reader
	closed int
}

func (r *trackingAIVPNBody) Close() error {
	r.closed++
	return nil
}
