{{/* Labels of every object of service `.`; pod selectors use the component alone. */}}
{{- define "tm.labels" -}}
app.kubernetes.io/component: {{ . }}
app.kubernetes.io/part-of: trading-model
{{- end }}

{{/* First-party image `.name`: by digest when deploy.yml resolved one, else by tag. */}}
{{- define "tm.image" -}}
{{- $v := .root.Values.image -}}
{{- with index .root.Values.digests .name -}}
{{ $v.registry }}/{{ $.name }}@{{ . }}
{{- else -}}
{{ $v.registry }}/{{ .name }}:{{ $v.tag }}
{{- end -}}
{{- end }}

{{/* Environment of Node service `.name`: the shared config, the bus config of a bus client, its own, its name. */}}
{{- define "tm.config" -}}
{{- $s := index .root.Values.services .name -}}
{{- $bus := dict -}}
{{- if $s.bus }}{{ $bus = merge (dict "REDIS_USERNAME" .name) .root.Values.busConfig }}{{ end -}}
{{- toYaml (merge (deepCopy (default dict $s.config)) $bus .root.Values.config (dict "SERVICE_NAME" .name "APP_VERSION" (default "dev" .root.Values.release.version))) -}}
{{- end }}

{{/* volumeAttributes of the csi.cert-manager.io volume of SPIFFE identity `.identity` (ADR-0011), files readable by gid `.group`. */}}
{{- define "tm.spiffe" -}}
csi.cert-manager.io/issuer-name: spiffe-ca
csi.cert-manager.io/uri-sans: spiffe://trading-model.local/ns/${POD_NAMESPACE}/sa/{{ .identity }}
csi.cert-manager.io/dns-names: {{ .identity }}
csi.cert-manager.io/key-algorithm: ECDSA
csi.cert-manager.io/duration: {{ .root.Values.spiffeDuration }}
# Renewed with 20 min left: CertificateExpiry fires under 15.
csi.cert-manager.io/renew-before: 20m
csi.cert-manager.io/fs-group: {{ .group | quote }}
{{- end }}
