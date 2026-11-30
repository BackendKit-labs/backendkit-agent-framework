export { otlpHttpSpanExporter, toOtlpSpan } from './otlpHttpExporter';
export type { OtlpHttpExporterOptions, OtlpHttpSpanExporter } from './otlpHttpExporter';
export { otelApiSpanExporter } from './otelApiExporter';
export type { OtelApiExporterOptions, OtelApiSpanExporter, OtelTracerPort } from './otelApiExporter';
export { mapSpan, toTraceId, toSpanId } from './mapping';
export type { MappedSpan, OtelAttributes } from './mapping';
