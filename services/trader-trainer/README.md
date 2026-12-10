# Trader Trainer

Evolves trading agents with a genetic algorithm and deep Q-learning on candles read from financial-scraper `GET /v2/candles` (ADR-0078).

- Service doc (API, config, dependencies): [docs/services/trader-trainer.md](../../docs/services/trader-trainer.md)
- Architecture: [ARCHITECTURE.md](./ARCHITECTURE.md)
- Environment variables: [ENV.md](../../docs/deployment/ENV.md#trader-trainer)
- Run and debug locally: [local service development](../../docs/getting-started/local-service-development.md)
- References: [genetic algorithm](../../docs/reference/genetic-algorithm.md), [neural network](../../docs/reference/neural-network.md), [training process](../../docs/reference/training-process.md)

```bash
bun run --filter trader-trainer test
```
