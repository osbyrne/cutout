import { Schema } from "effect";

export const RemovalRequest = Schema.Struct({
  image: Schema.instanceOf(Blob),
  publicPath: Schema.String,
});

export const RemovalResponse = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("progress"),
    key: Schema.String,
    current: Schema.Number,
    total: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("complete"),
    image: Schema.instanceOf(Blob),
  }),
  Schema.Struct({ kind: Schema.Literal("failed"), message: Schema.String }),
]);

export type RemovalResponse = typeof RemovalResponse.Type;
export type RemovalRequest = typeof RemovalRequest.Type;
