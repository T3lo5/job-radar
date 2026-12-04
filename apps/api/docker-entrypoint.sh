#!/bin/sh
# Entrypoint da API em produção.
# Aguarda o Postgres ficar saudável, aplica migrations e só então inicia a API.
set -e

PG_HOST="${POSTGRES_HOST:-postgres}"
PG_PORT="${POSTGRES_PORT:-5432}"
PG_USER="${POSTGRES_USER:-jobradar}"
PG_DB="${POSTGRES_DB:-jobradar}"

echo "[entrypoint] Aguardando Postgres em ${PG_HOST}:${PG_PORT}..."
if command -v pg_isready >/dev/null 2>&1; then
  until pg_isready -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" >/dev/null 2>&1; do
    echo "[entrypoint] Postgres ainda não respondeu, tentando novamente em 2s..."
    sleep 2
  done
else
  # Fallback sem postgresql-client: probe TCP via node (sempre presente na imagem).
  until node -e "const n=require('net');const s=n.createConnection({host:process.argv[1],port:+process.argv[2]});s.on('connect',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2000);" "$PG_HOST" "$PG_PORT" >/dev/null 2>&1; do
    echo "[entrypoint] Postgres ainda não respondeu, tentando novamente em 2s..."
    sleep 2
  done
fi
echo "[entrypoint] Postgres disponível."

echo "[entrypoint] Aplicando migrations (prisma migrate deploy)..."
if [ -x "./node_modules/.bin/prisma" ]; then
  ./node_modules/.bin/prisma migrate deploy
elif [ -f "./node_modules/prisma/build/index.js" ]; then
  node ./node_modules/prisma/build/index.js migrate deploy
else
  npx --yes prisma@5.22.0 migrate deploy
fi
echo "[entrypoint] Migrations aplicadas com sucesso."

echo "[entrypoint] Iniciando API..."
exec node dist/server.js
