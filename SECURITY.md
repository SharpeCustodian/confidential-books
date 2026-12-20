# Reporting a fault

Write to **security@sharpe.gg**. Please do not open a public issue for anything that could be used against someone before it is mended.

What matters most here, in this order:

1. **Wrong books without a warning**: an amount, a payment or a balance that is not what the network holds, where nothing says so.
2. **A key getting out**: anything secret in an answer, a log, a file or a message.
3. **A false proof or view accepted**: a check that passes when it should not.

It helps to have: which reader and release (`adapter.json`), what you ran, what came out, and what you expected. Send no real key, and no one's
real books: a test network, or numbers made up, will do.

What a reader cannot know is said in [spec/adapter.md](spec/adapter.md) and under "What varies" in its own README. If the code does less than
they say, that is a fault too.
