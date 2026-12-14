# subscribly-data

Catalogue public des prix pour l'application **Subscribly** (hébergement **0 €** via GitHub).

`prices.json` liste les services d'abonnement populaires, leurs domaines (pour les logos dynamiques) et leurs tarifs actuels. L'application télécharge ce fichier au lancement (au plus 1 fois par 24 h), le met en cache localement et alerte les utilisateurs lorsqu'un service suivi change de prix.

## 🤖 Bot de veille tarifaire automatique (GitHub Actions — 0 €)

Le workflow [`.github/workflows/check-prices.yml`](.github/workflows/check-prices.yml) tourne automatiquement **chaque lundi à 08h00 UTC** (et peut être lancé manuellement depuis l'onglet **Actions → Weekly Price Watcher Bot → Run workflow**).

Il fonctionne en **2 modes**, sans jamais pousser directement sur `main` :

1. **Mode RSS gratuit (actif par défaut, 0 configuration)**
   - Surveille les actualités tarifaires (Google News RSS) des 51 services sur les 14 derniers jours.
   - S'il repère une hausse annoncée, il ouvre/met à jour une **Issue GitHub** (`price-watch`) listant les articles et les liens directs vers les pages tarifs officielles ([`sources.json`](sources.json)).
2. **Mode Gemini gratuit + Google Search (PR automatique)**
   - Ajoute une clé gratuite **`GEMINI_API_KEY`** (Google AI Studio Free Tier) dans **Settings → Secrets and variables → Actions → New repository secret**.
   - Le bot vérifie automatiquement les tarifs officiels via Gemini + Google Search et, dès qu'un changement haute confiance est confirmé avec source officielle, il ouvre une **Pull Request** prête à merger en 1 clic sur la branche `bot/price-updates`.
   - Chaque PR passe automatiquement le validateur anti-régression [`.github/workflows/validate.yml`](.github/workflows/validate.yml) qui garantit qu'aucun nom de service ou de formule n'a été cassé.

## Structure

- `prices.json` — catalogue consommé par l'application Subscribly
- `sources.json` — URLs des pages tarifaires officielles des 51 services
- `scripts/validate-catalog.mjs` — validation de schéma + anti-régression (`--base origin/main`)
- `scripts/check-prices.mjs` — script du bot (`--service Netflix`, `--limit 5`, `--dry-run`, `--report report.md`)

## Règle importante

Ne jamais renommer un `service.name` ni un `tier.name` existant dans `prices.json` : ce sont les clés qui relient les abonnements enregistrés chez les utilisateurs au catalogue. Le workflow `Validate Price Catalog` bloque automatiquement tout renommage accidentel.
