"""A program that knows what it did. Each function under "the calls" waits in its own way, counts its calls and times them, for
run.mjs to hold against what Prioby says.
truth.py server             answers the calls
truth.py client <seconds>   makes them, then prints {"function": [calls, seconds]}
truth.py busy <seconds>     a neighbour on the same host that makes as many short calls as it can"""
import http.client, json, socket, ssl, subprocess, sys, threading, time

HOST = "truth-server"


# ---------- the server ----------
def answer(conn, idle=None):
    f = conn.makefile("rb")
    conn.settimeout(idle)
    try:
        while line := f.readline():
            size = 0
            while (h := f.readline().strip()):
                if h.lower().startswith(b"content-length:"):
                    size = int(h.split(b":")[1])
            f.read(size)
            kind, ms = line.split()[1].decode().split("/")[1:3]
            wait = int(ms) / 1000
            if kind == "wait":
                time.sleep(wait)
                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 200\r\n\r\n" + b"x" * 200)
            elif kind == "pieces":
                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 20000\r\n\r\n")
                for _ in range(10):
                    time.sleep(wait)
                    conn.sendall(b"x" * 2000)
            elif kind == "events":
                time.sleep(0.05)
                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: hello\n\n")
                while True:
                    time.sleep(wait)
                    conn.sendall(b"data: " + b"x" * 700 + b"\n\n")
    except TimeoutError:
        conn.unwrap()  # says goodbye (close_notify), as web servers do to an idle connection
    except OSError:
        pass
    finally:
        conn.close()


def server():
    subprocess.run("openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 9 -subj /CN=truth -keyout /tmp/k -out /tmp/c", shell=True, check=True, capture_output=True)
    tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    tls.load_cert_chain("/tmp/c", "/tmp/k")

    def listen(port, wrap):
        s = socket.create_server(("", port), backlog=512)
        while True:
            conn, _ = s.accept()
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            threading.Thread(target=wrap, args=(conn,), daemon=True).start()

    threading.Thread(target=listen, args=(8443, lambda c: answer(tls.wrap_socket(c, server_side=True), 3)), daemon=True).start()
    listen(80, answer)


# ---------- the calls ----------
did, lock = {}, threading.Lock()


def note(who, seconds):
    with lock:
        d = did.setdefault(who, [0, 0.0])
        d[0] += 1
        d[1] += seconds


def ask(conn, path, who, body=None):  # path: how the server answers, then a name that tells the requests apart
    t = time.perf_counter()
    conn.request("POST" if body else "GET", path, body)
    conn.getresponse().read()
    note(who, time.perf_counter() - t)


def plain():
    c = http.client.HTTPConnection(HOST, 80)
    c.connect()
    return c


def often(c=[]):
    c or c.append(plain())
    ask(c[0], "/wait/20/often", "often")


def seldom(c=[]):
    c or c.append(plain())
    ask(c[0], "/wait/2000/seldom", "seldom")


# the same request from two places, three times as often from one of them
def three_of_four(c=[]):
    c or c.append(plain())
    for _ in range(3):
        ask(c[0], "/wait/10/same", "three_of_four")


def one_of_four(c=[]):
    c or c.append(plain())
    ask(c[0], "/wait/10/same", "one_of_four")


def uploads(c=[]):
    c or c.append(plain())
    ask(c[0], "/wait/30/uploads", "uploads", b"x" * 1000000)


def in_pieces(c=[]):
    c or c.append(plain())
    ask(c[0], "/pieces/100/x", "in_pieces")


def then_idle():
    c = plain()
    ask(c, "/wait/30/idle", "then_idle")
    time.sleep(9)
    c.close()


def over_tls():
    ctx = ssl._create_unverified_context()
    s = socket.create_connection((HOST, 8443))
    t = time.perf_counter()
    s = ctx.wrap_socket(s)
    note("over_tls", time.perf_counter() - t)  # the handshake is a call too
    c = http.client.HTTPConnection(HOST)
    c.sock = s
    ask(c, "/wait/30/tls", "over_tls")
    time.sleep(7)  # the server closes the connection meanwhile
    s.recv(100)
    s.close()


def events():
    time.sleep(6)  # made once, so not among the first calls of a new process, which may have no function names yet
    s = socket.create_connection((HOST, 80))
    t = time.perf_counter()
    s.sendall(b"GET /events/4500/x HTTP/1.1\r\n\r\n")
    s.recv(4096)
    note("events", time.perf_counter() - t)
    while s.recv(4096):
        pass


def gives_up():
    c = plain()
    c.sock.settimeout(0.5)
    try:
        ask(c, "/wait/5000/lost", "")
    except TimeoutError:
        note("gives_up", 0.5)
    c.close()


def looks_up():
    t = time.perf_counter()
    socket.getaddrinfo(HOST, 80, type=socket.SOCK_STREAM)
    note("looks_up", time.perf_counter() - t)


def is_refused():
    t = time.perf_counter()
    try:
        socket.create_connection((HOST, 81))
    except ConnectionRefusedError:
        note("is_refused", time.perf_counter() - t)


def client(seconds):
    time.sleep(2)  # the profiler reads a new process at its first stacks, which have no function names yet
    end = time.time() + seconds

    def loop(fn, every):
        while time.time() < end:
            t = time.time()
            fn()
            time.sleep(max(0.0, every - (time.time() - t)))

    threading.Thread(target=events, daemon=True).start()
    ts = [threading.Thread(target=loop, args=a) for a in ((often, 0.05), (seldom, 9), (three_of_four, 0.1), (one_of_four, 0.1), (uploads, 0.2), (in_pieces, 1.5), (then_idle, 9), (over_tls, 7), (gives_up, 2), (looks_up, 0.2), (is_refused, 1))]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    print(json.dumps(did), flush=True)
    time.sleep(3600)  # the process stays, so that its last calls are read from a running one


def hurries(end):
    c = plain()
    while time.time() < end:
        ask(c, "/wait/0/x", "hurries")


def busy(seconds):
    time.sleep(2)
    ts = [threading.Thread(target=hurries, args=(time.time() + seconds,)) for _ in range(4)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    print(json.dumps(did), flush=True)
    time.sleep(3600)


{"server": server, "client": lambda: client(float(sys.argv[2])), "busy": lambda: busy(float(sys.argv[2]))}[sys.argv[1]]()
