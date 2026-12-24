#!/usr/bin/env bash
# Vérifie, reconstruit et teste le serveur MCP Philoscopia servi à Hermes.
#
#   ./rebuild.sh          validation + build + smoke test   (après un changement de code)
#   ./rebuild.sh --data   validation seule                  (après une édition de data/ : le
#                                                           corpus est relu au démarrage, aucun
#                                                           build n'est nécessaire)
#
# Dans les deux cas, redémarrer la session Hermes pour que le serveur relise le corpus.
set -euo pipefail
cd "$(dirname "$0")"

echo "== vérification de base du corpus =="
node scripts/check-json.mjs

echo "== validation stricte des fiches (schéma, axes, pôles, références) =="
(cd mcp && node scripts/validate-profiles.mjs)

if [[ "${1:-}" == "--data" ]]; then
  echo
  echo "OK (data seulement). Redémarre la session Hermes : le corpus est lu au démarrage."
  exit 0
fi

echo "== build du serveur MCP =="
cd mcp
npm ci --no-audit --no-fund
npm run build

echo "== smoke test bout en bout (client MCP réel) =="
node scripts/smoke-test.mjs

echo
echo "OK. Redémarre la session Hermes pour que le nouveau corpus soit servi."
