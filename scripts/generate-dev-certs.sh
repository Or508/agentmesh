#!/usr/bin/env bash
set -euo pipefail

# Git Bash rewrites a leading /CN=... into a Windows path. These keep -subj intact.
export MSYS_NO_PATHCONV=1
export MSYS2_ARG_CONV_EXCL='*'

CERT_DIR="${CERT_DIR:-backend/certs}"
mkdir -p "$CERT_DIR"

echo "==> Generating dev mTLS certificates in $CERT_DIR..."

# 1. Root CA
openssl req -x509 -newkey rsa:4096 -days 365 -nodes \
  -keyout "$CERT_DIR/ca.key" \
  -out "$CERT_DIR/ca.crt" \
  -subj "/CN=AgentMesh-Dev-CA/O=AgentMesh/C=US"

# 2. Server Certificate (Runner)
openssl req -newkey rsa:2048 -nodes \
  -keyout "$CERT_DIR/server.key" \
  -out "$CERT_DIR/server.csr" \
  -subj "/CN=localhost/O=AgentMesh/C=US"

# A real file: Git Bash openssl.exe cannot read a /dev/fd process substitution.
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\n' > "$CERT_DIR/server.ext"

openssl x509 -req -days 365 \
  -in "$CERT_DIR/server.csr" \
  -CA "$CERT_DIR/ca.crt" \
  -CAkey "$CERT_DIR/ca.key" \
  -CAcreateserial \
  -out "$CERT_DIR/server.crt" \
  -extfile "$CERT_DIR/server.ext"

# 3. Client Certificate (API Server)
openssl req -newkey rsa:2048 -nodes \
  -keyout "$CERT_DIR/client.key" \
  -out "$CERT_DIR/client.csr" \
  -subj "/CN=agentmesh-api/O=AgentMesh/C=US"

openssl x509 -req -days 365 \
  -in "$CERT_DIR/client.csr" \
  -CA "$CERT_DIR/ca.crt" \
  -CAkey "$CERT_DIR/ca.key" \
  -CAcreateserial \
  -out "$CERT_DIR/client.crt"

rm -f "$CERT_DIR"/*.csr "$CERT_DIR"/*.srl "$CERT_DIR"/*.ext
chmod 600 "$CERT_DIR"/*.key
chmod 644 "$CERT_DIR"/*.crt

echo "==> mTLS dev certificates successfully generated."
