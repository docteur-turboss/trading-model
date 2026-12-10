# Compliance Framework

> **Last review:** 2026-11

Map of the regulations that apply to the platform. Processing activities: [Data Processing Register](data-processing-register.md). Document inventory: [README](README.md).

## 1. Regulatory Applicability Matrix

| Regulation | Scope | Applicable | Rationale |
|---|---|---|---|
| **GDPR** (EU) 2016/679 | Data protection and privacy | ✅ Yes | Platform operates in EU jurisdiction. Art. 30 register required regardless of data type |
| **MiFID II** Directive 2014/65/EU | Financial instruments, algorithmic trading | ⚠️ If operated by an investment firm / financial entity; research by a natural person today | Algorithmic trading research on financial instruments |
| **MiCA** Regulation (EU) 2023/1114, Title VI (Art. 86-92) | Market abuse in crypto-assets (BTCUSDT, ETH…) | ⚠️ Would apply to any person from the first real trading of crypto-assets; not triggered while there is no live execution | Agents could generate manipulative patterns on traded pairs. Applicability to the operating entity to be confirmed by counsel |
| **MAR** Regulation (EU) 596/2014 | Market abuse prevention | ⚠️ Only for financial instruments (equities via Twelve Data), if operated by an investment firm / financial entity; research by a natural person today | Same agent patterns, on instruments within MAR scope |
| **PCI-DSS** | Payment card data | ❌ No | No payment card data processed |
| **CCPA** (California) | Consumer privacy | ❌ No | No consumer data processed; personal data is limited to what the [register](data-processing-register.md) lists |
| **LGPD** (Brazil) | Data protection | ❌ No | No Brazilian personal data. GDPR equivalence sufficient |
| **SOX** (US) | Financial reporting | ❌ No | Not a publicly traded company |

## 2. Control Mapping by Regulation

MiFID II and MAR controls: [Algorithmic Trading Compliance](algorithmic-trading-compliance.md); record-keeping: [Data Retention Policy](data-retention-policy.md).

### 2.1 DORA Control Map

DORA (Regulation (EU) 2022/2554) binds authorised financial entities, not an unauthorised natural person: this map is a good-practice reference, not an obligation.

| Article | Requirement | Platform Control |
|---|---|---|
| **Art. 5-8** | ICT risk management framework | ISMS aligned with ISO 27001 (see [Information Security Policy](information-security-policy.md)) |
| **Art. 9-10** | ICT incident management | [Incident Response Policy](incident-response-policy.md) with classification levels |
| **Art. 11-13** | Digital operational resilience testing | CI/CD pipeline, contract tests, E2E tests, weekly Stryker mutation run (`mutation-testing.yml`, `break: 50`; scope in [testing standards](../standards/testing-standards.md)) |
| **Art. 14-16** | Third-party ICT risk | [Third-Party DPAs](third-party-dpas.md) assessment |
| **Art. 17-23** | Information sharing, register of information | Processing register maintained |
| **Art. 24-26** | Oversight framework for critical third parties | Binance API assessed as non-critical data source; its availability from the EU after Binance's MiCA exit is tracked in [ADR-0026](../adr/0026-binance-public-market-data-kept.md) |

## 3. Regulatory Calendar

| Frequency | Activity | Responsible |
|---|---|---|
| **Quarterly** | Review data processing register for accuracy | Maintainer (single role) |
| **Quarterly** | Review third-party assessments | Maintainer |
| **Annual** | Full DPIA review | Maintainer |
| **Annual** | Information security policy review | Maintainer |
| **Annual** | Algorithmic trading conformance self-assessment | Maintainer |
| **Annual** | Access control audit | Maintainer |
| **Annual** | Incident response tabletop exercise | Maintainer |
| **Annual** | Business continuity plan test | Maintainer |
| **Ad-hoc** | Any significant change to architecture or data processing | Maintainer |

## 4. Regulatory Contact

| Authority | Regulation | Notification Period |
|---|---|---|
| **CNIL** (FR) | GDPR | 72h for personal data breach (Art. 33) |
