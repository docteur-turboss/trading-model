# Data Protection Impact Assessment (DPIA)

> **Performed:** 2026-06 (revised 2026-10 after audit 13.09)  
> **Assessment scope:** trading-model platform (all services and shared packages)  
> **Methodology:** CNIL PIA framework (Art. 35 GDPR)

## 1. System Overview

The trading-model platform is a microservices-based algorithmic trading research infrastructure. It ingests market data from Binance, trains machine learning trading agents via genetic algorithms and deep Q-learning, and routes inter-service messages through an internal message bus. Its personal data is listed in §2.

## 2. Necessity and Proportionality Assessment

| Question                                  | Answer | Justification                                                                                                                                                     |
| ----------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is personal data collected?               | **Minimal** | Only the caller IP of the public API, truncated by the edge-proxy (IPv4 /24, IPv6 /48) before it is logged or forwarded, kept 31 days in Loki (register activity 6). Operators' e-mail, name, login and pseudonymous API key name: register activity 8. DVF sale rows (memory only) and public persons named in document titles: activity 1 |
| Are data subjects informed?               | **Callers and operators only** | API callers and operators: yes, [privacy notice](privacy-notice.md) (Art. 13), cited by the OpenAPI. Persons in DVF rows and titles: not individually (Art. 14(5)(b), register activity 1) |
| Is consent required?                      | **No** | Art. 6(1)(f) — legitimate interest applies. No human interaction occurs                                                                                           |
| Is profiling performed?                   | **No** | The system makes no decisions about individuals. ML agents make trading decisions on synthetic/market data                                                        |

## 3. Risk Analysis

### Risk 1: Accidental Introduction of Personal Data

| Dimension       | Assessment                                                                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Likelihood**  | Low — no user creation endpoint; the public API is read/admin only, through the edge-proxy                                                                                                                                        |
| **Impact**      | Medium — if PII accidentally entered via log messages or payloads                                                                                                                                                         |
| **Severity**    | Acceptable                                                                                                                                                                                                                |
| **Mitigations** | IP truncation and access-log minimisation ([register](data-processing-register.md), activity 6). Log redaction by `sensitive-data-sanitizer.ts` before persistence ([register](data-processing-register.md), activity 6). Payload sanitizer anti-injection |

### Risk 2: Secret Key Exposure

| Dimension       | Assessment                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| **Likelihood**  | Low — mTLS between services, disk encryption (planned, [Encryption at Rest](../deployment/ENCRYPTION_AT_REST.md)), automountServiceAccountToken: false                   |
| **Impact**      | High — compromise of the SPIFFE CA key / SVIDs or service tokens could disrupt platform security                                    |
| **Severity**    | Tolerable (not PII-related)                                                                                       |
| **Mitigations** | Automatic SVID rotation (1 h TTL, ADR-0011), backup CronJob daily, incident response procedure, SOPS-encrypted K8s secrets |

### Risk 3: Binance Data Transfer (Cayman Islands)

Likelihood: Low. Impact: Low. Severity: Negligible (market data only, no personal data). Assessment: [Third-Party DPAs](third-party-dpas.md#binance-api).

## 4. Data Protection by Design Measures

Measures (minimal PII, TLS, encryption, log redaction, audit trail, retention): [register](data-processing-register.md), [Data Retention Policy](data-retention-policy.md), [Encryption at Rest](../deployment/ENCRYPTION_AT_REST.md).

## 5. DPIA Action Items

No open action.

## 6. Conclusion

**The trading-model platform does not require prior consultation with a supervisory authority under Art. 36 GDPR**, because:

1. The personal data is minimal (screening above): no large-scale processing, no profiling, no special categories. Offence data (Art. 10): litigation and legal-news headlines may name prosecuted persons, so `sec-litigation-releases` and `gdelt-legal-news` store no title, no URL path and no title hash; they keep for 90 days an `id` (sha256 of the source and the article guid or URL), recomputable from the public source, so treated as pseudonymised data and used only for replay idempotence
2. The residual risks (secret exposure, data transfer) are mitigated by encryption, rotation, and procedural safeguards

**Overall DPIA status:** Compliant.
