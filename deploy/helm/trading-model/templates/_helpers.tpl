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

{{/* Environment of Node service `.name`: the shared config, the bus config of a bus client, its own. */}}
{{- define "tm.config" -}}
{{- $s := index .root.Values.services .name -}}
{{- $bus := dict -}}
{{- if $s.bus }}{{ $bus = merge (dict "REDIS_USERNAME" .name) .root.Values.busConfig }}{{ end -}}
{{- toYaml (merge (deepCopy (default dict $s.config)) $bus .root.Values.config (dict "APP_VERSION" (default "dev" .root.Values.release.version))) -}}
{{- end }}
