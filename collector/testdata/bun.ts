// The app of TestKernelBun: it works after the first line on stdin, and prints how long each of its functions was busy or waited.
import net from "node:net";
type Took = Record<string, number>;
const took: Took = {};
const [http, tcp, tcp2] = process.argv.slice(2).map(Number) as [number, number, number];

function hashOrder(until: number): number {
  let h = 7;
  while (performance.now() < until) for (let i = 0; i < 20000; i++) h = (h * 31 + i) % 1000003;
  return h;
}
const priceCart = (until: number): number => {
  let s = 0;
  while (performance.now() < until) for (let i = 0; i < 20000; i++) s = (s + i * 3) % 999983;
  return s;
};
async function fetchStock(
  path = "/",
): Promise<string> {
  const r = await fetch(`http://127.0.0.1:${http}${path}`);
  return r.text();
}
const conn = net.connect({ port: tcp, host: "127.0.0.1", noDelay: true });
let got: (d: Buffer) => void;
conn.on("data", (d) => got(d));
async function askLedger(): Promise<string> {
  const reply = new Promise<Buffer>((ok) => (got = ok));
  conn.write("balance\n");
  const d = await reply;
  return d.toString();
}
async function timed(name: string, f: () => unknown): Promise<void> {
  const t = performance.now();
  await f();
  took[name] = (took[name] ?? 0) + performance.now() - t;
}
async function round(): Promise<void> {
  await timed("hashOrder", () => hashOrder(performance.now() + 20));
  await timed("priceCart", () => priceCart(performance.now() + 10));
  await timed("fetchStock", () => fetchStock());
  await timed("askLedger", askLedger);
}
async function rounds(ms: number): Promise<void> {
  for (const end = performance.now() + ms; performance.now() < end; ) await round();
}
// A client's reader is often an async generator: here the first ones that go on after a reply. On a port of its own: calls whose
// stack is not read go to the functions seen on their port lately, and a round is too short to forget this one.
async function* balances(): AsyncGenerator<Buffer> {
  const conn = net.connect({ port: tcp2, host: "127.0.0.1", noDelay: true });
  conn.on("data", (d) => got(d));
  for (;;) {
    const reply = new Promise<Buffer>((ok) => (got = ok));
    conn.write("balance\n");
    yield await reply;
  }
}
async function readFirst(ms: number): Promise<void> {
  const end = performance.now() + ms;
  for await (const _ of balances()) {
    hashOrder(performance.now() + 20);
    priceCart(performance.now() + 10);
    if (performance.now() > end) break;
  }
}
let first = true;
console.log("ready");
for await (const _ of console) {
  await (first ? readFirst : rounds)(3000);
  first = false;
  console.log(JSON.stringify(took));
  for (const k in took) delete took[k];
}
