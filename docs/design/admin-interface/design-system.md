---
name: "Sentinelle Sim"
description: "Système de design sombre et sobre pour console d'observation d'infrastructure de trading en simulation."
---

## Overview

Sentinelle Sim est conçu pour un administrateur unique qui doit évaluer la santé complète d'une infrastructure de trading en simulation en moins de cinq secondes. L'interface adopte l'esthétique d'une salle de contrôle industrielle sobre : aucune décoration superflue, aucun dégradé, aucun effet néon, aucune ombre portée lourde. La hiérarchie repose sur la clarté typographique, des surfaces gris-bleu très foncées nettement délimitées par des bordures fines et une codification stricte des états (vert, orange, rouge), toujours accompagnée d'une icône et d'un mot explicite.

## Colors

La palette s'ancre sur un fond gris-bleu très foncé (`#0D141C`) qui évite le noir pur pour prévenir le halo lumineux du texte clair (`#DCE3EE`). Les couleurs d'état (`ok`, `warn`, `error`) sont strictement réservées à la signalisation opérationnelle et ne servent jamais de décoration.

- **Surfaces et texte :** Hiérarchie tonale en quatre paliers gris-bleu (`surface` vers `surface-container-high`) avec texte principal `#DCE3EE` et secondaire `#C3C6D1`.
- **Primaire et neutres :** Bleu acier sobre (`primary`, `primary-container`) pour les éléments interactifs neutres et les liaisons du flux.
- **États opérationnels :** Vert (`ok`), orange (`warn`) et rouge (`error`) avec leurs conteneurs à faible saturation pour les bandeaux, nœuds et jauges.

```yaml
colors:
  primary: "#A7C8FF"
  on-primary: "#003060"
  primary-container: "#4A6FA5"
  on-primary-container: "#EDF1FF"
  secondary: "#BAC7E1"
  on-secondary: "#243145"
  secondary-container: "#3A475D"
  on-secondary-container: "#A8B6CF"
  tertiary: "#EDC065"
  on-tertiary: "#412D00"
  tertiary-container: "#8C6814"
  on-tertiary-container: "#FFF0D9"
  error: "#FFB3AD"
  on-error: "#68000A"
  error-container: "#930013"
  on-error-container: "#FFDAD7"
  ok: "#4AE176"
  on-ok: "#003915"
  ok-container: "#005321"
  on-ok-container: "#6BFF8F"
  warn: "#FFB95F"
  on-warn: "#472A00"
  warn-container: "#653E00"
  on-warn-container: "#FFDDB8"
  background: "#0D141C"
  on-background: "#DCE3EE"
  surface: "#0D141C"
  surface-dim: "#0D141C"
  surface-bright: "#333A43"
  surface-container-lowest: "#080F16"
  surface-container-low: "#151C24"
  surface-container: "#192028"
  surface-container-high: "#242B33"
  surface-container-highest: "#2E353E"
  on-surface: "#DCE3EE"
  surface-variant: "#43474F"
  on-surface-variant: "#C3C6D1"
  outline: "#8D919A"
  outline-variant: "#43474F"
  inverse-surface: "#DCE3EE"
  inverse-on-surface: "#2A313A"
  inverse-primary: "#395F94"
```

## Typography

La typographie associe **Red Hat Display** pour les titres de section, **Commissioner** pour les libellés et le fil d'événements en français, et **Red Hat Mono** avec `tabular-nums` obligatoire pour toutes les métriques, horodatages, pourcentages et identifiants de marché.

```yaml
typography:
  display-lg:
    fontFamily: "Red Hat Display"
    fontSize: 40px
    fontWeight: 600
    lineHeight: 46px
    letterSpacing: -0.5px
  display-lg-mobile:
    fontFamily: "Red Hat Display"
    fontSize: 28px
    fontWeight: 600
    lineHeight: 34px
    letterSpacing: -0.3px
  headline-lg:
    fontFamily: "Red Hat Display"
    fontSize: 22px
    fontWeight: 600
    lineHeight: 28px
    letterSpacing: -0.2px
  headline-md:
    fontFamily: "Red Hat Display"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  title-md:
    fontFamily: "Commissioner"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  title-sm:
    fontFamily: "Commissioner"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0.1px
  body-md:
    fontFamily: "Commissioner"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 22px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Commissioner"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Commissioner"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 20px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Commissioner"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0.1px
  label-sm:
    fontFamily: "Commissioner"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.3px
  mono-lg:
    fontFamily: "Red Hat Mono"
    fontSize: 20px
    fontWeight: 600
    lineHeight: 26px
    letterSpacing: -0.2px
  mono-md:
    fontFamily: "Red Hat Mono"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 20px
    letterSpacing: 0px
  mono-sm:
    fontFamily: "Red Hat Mono"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0px
```

## Layout & Spacing

Sur ordinateur (1280px et plus), la console occupe une grille structurée sans défilement superflu : bandeau d'état global pleine largeur en haut, zone centrale divisée entre le schéma du flux (gauche/centre, avec le Journal d'audit raccordé en dessous) et le fil en direct (colonne de droite), puis rangée inférieure à trois panneaux égaux (Agent en cours, Risque, Maintenance). Sur téléphone (390px), la grille passe en colonne unique strictement ordonnée : état global, problèmes actifs, fil en direct, puis maintenance (avec accès secondaire au reste des métriques).

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 12px
  gutter-lg: 16px
  gutter-xl: 24px
  section: 24px
  page-margin: 16px
```

## Elevation & Depth

Aucun flou d'arrière-plan, aucune ombre portée diffuse, aucun dégradé. La profondeur repose exclusivement sur les paliers tonals gris-bleu (`surface` → `surface-container-low` → `surface-container` → `surface-container-high`) et sur des bordures nettes de `1px` en `outline-variant`. Les modales de confirmation utilisent `surface-container-high` avec un fond `scrim` opaque à 75 %.

## Shapes

Des angles nets et techniques renforcent la rigueur de salle de contrôle : rayons de `4px` pour les boutons et badges, `6px` par défaut pour les blocs du flux et les panneaux, `8px` pour les fenêtres de confirmation.

```yaml
rounded:
  xs: 2px
  sm: 4px
  DEFAULT: 6px
  md: 8px
  lg: 12px
  full: 9999px
```

## Motion & Micro-interaction

Les transitions sont rapides et sèches (`100ms` pour les survols et changements de filtre, `150ms` pour l'ouverture des modales de confirmation). Aucune animation continue, aucun point clignotant décoratif.

```yaml
motion:
  state-change:
    duration: 100ms
    delay: 0ms
    timingFunction: ease-out
  modal-enter:
    duration: 150ms
    delay: 0ms
    timingFunction: ease-out
```

## Voice & Content Strategy

- **Ton :** Factuel, direct, sans jargon marketing ni emphase. Chaque message tient en une phrase courte en français.
- **États :** Toujours un couple icône + mot (`OK`, `Retard`, `Refusé`, `Actif`, `Arrêté`). Jamais de couleur seule.
- **Chiffres :** Format français avec virgule décimale ou point technique cohérent, toujours en chasse fixe (`tabular-nums`), horodatage sur 24 heures (`HH:MM` ou `HH:MM:SS`).
- **Sécurité :** Aucune clé API, aucun mot de passe, aucun champ de saisie de secret n'apparaît dans l'interface.

## Components

The Stitch export holds no component file: the components are in the screens (`*.html.txt`).
