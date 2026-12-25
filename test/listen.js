// Starts `app` on a free local port and gives the server. The system can hand
// out a port that fetch refuses to call ("bad port": 6000 and 6665 are two), so
// one it refuses is given up for another.
export async function listen(app) {
  const server = await new Promise((done, fail) => {
    const s = app.listen(0, "127.0.0.1", (err) => (err ? fail(err) : done(s)));
  });
  // The server closes a connection left idle for 5 seconds. The test process
  // can stall longer than that (database tests that block, a busy machine), and
  // the next request then goes down a pooled connection that is already gone.
  server.keepAliveTimeout = 0;
  try {
    await (await fetch(`http://127.0.0.1:${server.address().port}/`)).arrayBuffer();
    return server;
  } catch (err) {
    if (err.cause?.message !== "bad port") {
      server.close();
      throw err;
    }
  }
  // Closed only after the next one is found, so the same port is not given twice.
  try {
    return await listen(app);
  } finally {
    server.close();
  }
}
