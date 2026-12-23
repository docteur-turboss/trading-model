# Trader Trainer

Evolves trading agents with a genetic algorithm and deep Q-learning on candles, order book, trade bars and signals read from the financial-scraper HTTP API (ADR-0078, ADR-0099).

- Service doc (API, config, dependencies): [docs/services/trader-trainer.md](../../docs/services/trader-trainer.md)
- Architecture: [ARCHITECTURE.md](./ARCHITECTURE.md)
- Environment variables: [ENV.md](../../docs/deployment/ENV.md#trader-trainer)
- Run and debug locally: [local service development](../../docs/getting-started/local-service-development.md)

```bash
bun run --filter trader-trainer test
```
