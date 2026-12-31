#!/bin/sh
# SPIFFE certificates of the compose stack (ADR-0011), run by the `certs` service at
# every `up`: a dev CA (volume spiffe-ca, created on the first run, never in the
# repository) and, for each workload, tls.crt / tls.key / ca.crt in its volume
# /out/<volume suffix>, with the SAN of Kubernetes:
# URI spiffe://trading-model.local/ns/trading-model/sa/<name> and DNS <name>.
# A certificate is issued again when it has less than 7 days left.
set -eu
umask 022
CA=/ca
if [ ! -s "$CA/ca.key" ]; then
	openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
		-subj /CN=trading-model.local -keyout "$CA/ca.key" -out "$CA/ca.crt"
	chmod 0600 "$CA/ca.key"
fi
# <volume suffix>:<SPIFFE service name>
for pair in scraper:financial-scraper trainer:trader-trainer gateway:api-gateway audit:audit-logger \
	evaluator:model-evaluator risk:risk-execution decision:decision-consumer edge:edge-proxy \
	prometheus:prometheus blackbox:blackbox-exporter admin:admin-interface; do
	dir="/out/${pair%%:*}" name="${pair#*:}"
	if [ -s "$dir/tls.crt" ] && [ "$(cat "$CA/ca.crt")" = "$(cat "$dir/ca.crt")" ] &&
		openssl x509 -in "$dir/tls.crt" -noout -checkend 604800 >/dev/null; then
		continue
	fi
	openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$name" \
		-keyout "$dir/tls.key.new" -out "$dir/req.csr" 2>/dev/null
	printf 'subjectAltName=URI:spiffe://trading-model.local/ns/trading-model/sa/%s,DNS:%s\nextendedKeyUsage=serverAuth,clientAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\n' \
		"$name" "$name" >"$dir/ext.cnf"
	openssl x509 -req -in "$dir/req.csr" -CA "$CA/ca.crt" -CAkey "$CA/ca.key" -CAcreateserial \
		-days 90 -extfile "$dir/ext.cnf" -out "$dir/tls.crt.new" 2>/dev/null
	# The services run as other users and read the key; the volume is mounted by this job and its service only.
	chmod 0644 "$dir/tls.key.new"
	cp "$CA/ca.crt" "$dir/ca.crt"
	mv "$dir/tls.key.new" "$dir/tls.key"
	mv "$dir/tls.crt.new" "$dir/tls.crt"
	rm -f "$dir/req.csr" "$dir/ext.cnf"
	echo "certificate of $name issued"
done
