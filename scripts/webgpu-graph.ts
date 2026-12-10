/**
 * Rewrites an ONNX model so ONNX Runtime's WebGPU execution provider can run
 * it entirely on the GPU, without changing what it computes:
 *
 * - `Concat` nodes with more than `GROUP` inputs, and `Split` nodes with more
 *   than `GROUP` outputs, become small trees of the same operator. Each tensor
 *   is a storage buffer, and WebGPU only guarantees 8 per shader stage.
 *   BiRefNet's patch reshuffling uses up to 1024-way concatenations.
 * - `Sum` becomes a chain of `Add`. The WebGPU provider has no `Sum` kernel,
 *   so ONNX Runtime would run it on the CPU and copy BiRefNet's deformable
 *   convolution samples (up to 392 MiB each) into WebAssembly memory, which
 *   runs out of its 4 GiB.
 *
 * Only the fields this needs are decoded. Everything else is copied as raw
 * protobuf bytes.
 */

const GROUP = 7;

type Field = {
  number: number;
  wire: number;
  /** The complete encoded field, tag included. */
  raw: Uint8Array;
  /** The value of a varint field. */
  varint?: bigint;
  /** The payload of a length-delimited field. */
  bytes?: Uint8Array;
};

function readVarint(buffer: Uint8Array, offset: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (shift > 63n) throw new Error("Malformed varint in ONNX model");
    const byte = buffer[offset++];
    if (byte === undefined) throw new Error("Truncated ONNX model");
    result |= BigInt(byte & 0x7f) << shift;
    if (byte < 0x80) return [result, offset];
    shift += 7n;
  }
}

function readFields(buffer: Uint8Array): Field[] {
  const fields: Field[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    const [tag, afterTag] = readVarint(buffer, offset);
    offset = afterTag;
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    const field: Field = { number, wire, raw: buffer };
    if (wire === 0) {
      [field.varint, offset] = readVarint(buffer, offset);
    } else if (wire === 2) {
      const [length, afterLength] = readVarint(buffer, offset);
      if (length > BigInt(buffer.length - afterLength))
        throw new Error("Truncated ONNX model");
      const end = afterLength + Number(length);
      field.bytes = buffer.subarray(afterLength, end);
      offset = end;
    } else if (wire === 1) {
      if (offset + 8 > buffer.length) throw new Error("Truncated ONNX model");
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > buffer.length) throw new Error("Truncated ONNX model");
      offset += 4;
    } else throw new Error(`Unsupported protobuf wire type ${wire}`);
    field.raw = buffer.subarray(start, offset);
    fields.push(field);
  }
  return fields;
}

function varint(value: bigint | number): Uint8Array {
  let rest = BigInt.asUintN(64, BigInt(value));
  const bytes: number[] = [];
  do {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    bytes.push(rest ? low | 0x80 : low);
  } while (rest);
  return Uint8Array.from(bytes);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const text = (bytes: Uint8Array | undefined) => decoder.decode(bytes);

const lengthField = (number: number, bytes: Uint8Array) =>
  concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
const stringField = (number: number, value: string) =>
  lengthField(number, encoder.encode(value));
const varintField = (number: number, value: bigint | number) =>
  concat([varint(number << 3), varint(value)]);

// Field numbers from onnx.proto.
const MODEL_GRAPH = 7;
const GRAPH_NODE = 1;
const GRAPH_INITIALIZER = 5;
const NODE_INPUT = 1;
const NODE_OUTPUT = 2;
const NODE_NAME = 3;
const NODE_OP_TYPE = 4;
const NODE_ATTRIBUTE = 5;
const ATTRIBUTE_NAME = 1;
const ATTRIBUTE_INT = 3;
const ATTRIBUTE_TENSOR = 5;
const ATTRIBUTE_TYPE = 20;
const ATTRIBUTE_TYPE_INT = 2;
const TENSOR_DIMS = 1;
const TENSOR_DATA_TYPE = 2;
const TENSOR_INT64_DATA = 7;
const TENSOR_NAME = 8;
const TENSOR_RAW_DATA = 9;
const TENSOR_INT64 = 7;

type Node = {
  raw: Uint8Array;
  opType: string;
  name: string;
  inputs: string[];
  outputs: string[];
  /** Integer attributes, such as `axis`. */
  ints: Map<string, bigint>;
  /** The `value` tensor of a `Constant` node. */
  value?: Uint8Array;
};

function readNode(raw: Uint8Array, payload: Uint8Array): Node {
  const node: Node = {
    raw,
    opType: "",
    name: "",
    inputs: [],
    outputs: [],
    ints: new Map(),
  };
  for (const field of readFields(payload)) {
    if (field.number === NODE_INPUT) node.inputs.push(text(field.bytes));
    else if (field.number === NODE_OUTPUT) node.outputs.push(text(field.bytes));
    else if (field.number === NODE_NAME) node.name = text(field.bytes);
    else if (field.number === NODE_OP_TYPE) node.opType = text(field.bytes);
    else if (field.number === NODE_ATTRIBUTE && field.bytes) {
      let name = "";
      let int: bigint | undefined;
      let tensor: Uint8Array | undefined;
      for (const part of readFields(field.bytes)) {
        if (part.number === ATTRIBUTE_NAME) name = text(part.bytes);
        else if (part.number === ATTRIBUTE_INT) int = part.varint;
        else if (part.number === ATTRIBUTE_TENSOR) tensor = part.bytes;
      }
      if (int !== undefined) node.ints.set(name, BigInt.asIntN(64, int));
      if (name === "value") node.value = tensor;
    }
  }
  return node;
}

function encodeNode(
  opType: string,
  name: string,
  inputs: string[],
  outputs: string[],
  axis?: bigint,
): Uint8Array {
  const parts = [
    ...inputs.map((input) => stringField(NODE_INPUT, input)),
    ...outputs.map((output) => stringField(NODE_OUTPUT, output)),
    stringField(NODE_NAME, name),
    stringField(NODE_OP_TYPE, opType),
  ];
  if (axis !== undefined)
    parts.push(
      lengthField(
        NODE_ATTRIBUTE,
        concat([
          stringField(ATTRIBUTE_NAME, "axis"),
          varintField(ATTRIBUTE_INT, axis),
          varintField(ATTRIBUTE_TYPE, ATTRIBUTE_TYPE_INT),
        ]),
      ),
    );
  return lengthField(GRAPH_NODE, concat(parts));
}

function tensorName(payload: Uint8Array): string | undefined {
  const field = readFields(payload).find((part) => part.number === TENSOR_NAME);
  return field && text(field.bytes);
}

function int64Values(payload: Uint8Array): bigint[] {
  const fields = readFields(payload);
  const type = fields.find((part) => part.number === TENSOR_DATA_TYPE)?.varint;
  if (type !== BigInt(TENSOR_INT64))
    throw new Error("Expected an int64 tensor of split sizes");
  const raw = fields.find((part) => part.number === TENSOR_RAW_DATA)?.bytes;
  if (raw) {
    if (raw.byteLength % 8 !== 0)
      throw new Error("Malformed int64 tensor of split sizes");
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    return Array.from({ length: raw.byteLength / 8 }, (_, index) =>
      view.getBigInt64(index * 8, true),
    );
  }
  const values: bigint[] = [];
  for (const part of fields.filter(
    (item) => item.number === TENSOR_INT64_DATA,
  )) {
    if (part.varint !== undefined) values.push(BigInt.asIntN(64, part.varint));
    else if (part.bytes) {
      // Packed repeated int64.
      let offset = 0;
      while (offset < part.bytes.length) {
        const [value, next] = readVarint(part.bytes, offset);
        values.push(BigInt.asIntN(64, value));
        offset = next;
      }
    }
  }
  return values;
}

function encodeInt64Tensor(name: string, values: bigint[]): Uint8Array {
  const raw = new Uint8Array(values.length * 8);
  const view = new DataView(raw.buffer);
  values.forEach((value, index) => view.setBigInt64(index * 8, value, true));
  return lengthField(
    GRAPH_INITIALIZER,
    concat([
      lengthField(TENSOR_DIMS, varint(values.length)),
      varintField(TENSOR_DATA_TYPE, TENSOR_INT64),
      stringField(TENSOR_NAME, name),
      lengthField(TENSOR_RAW_DATA, raw),
    ]),
  );
}

const groups = <T>(items: T[], size = GROUP) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, index * size + size),
  );

export function rewriteForWebGpu(model: Uint8Array): Uint8Array {
  const modelFields = readFields(model);
  const graphField = modelFields.find((field) => field.number === MODEL_GRAPH);
  if (!graphField?.bytes) throw new Error("The ONNX model has no graph");
  const graphFields = readFields(graphField.bytes);

  const nodes = graphFields
    .filter((field) => field.number === GRAPH_NODE && field.bytes)
    .map((field) => readNode(field.raw, field.bytes ?? new Uint8Array()));
  const constants = new Map<string, Uint8Array>();
  for (const field of graphFields)
    if (field.number === GRAPH_INITIALIZER && field.bytes) {
      const name = tensorName(field.bytes);
      if (name) constants.set(name, field.bytes);
    }
  for (const node of nodes)
    if (node.opType === "Constant" && node.value && node.outputs[0])
      constants.set(node.outputs[0], node.value);

  let counter = 0;
  const fresh = (base: string) => `${base}__webgpu${++counter}`;
  const newNodes: Uint8Array[] = [];
  const newInitializers: Uint8Array[] = [];

  for (const node of nodes) {
    const output = node.outputs[0] ?? "";
    if (node.opType === "Concat" && node.inputs.length > GROUP) {
      const axis = node.ints.get("axis");
      let inputs = node.inputs;
      while (inputs.length > GROUP)
        inputs = groups(inputs).map((part) => {
          if (part.length === 1) return part[0] ?? "";
          const merged = fresh(output);
          newNodes.push(
            encodeNode("Concat", fresh(node.name), part, [merged], axis),
          );
          return merged;
        });
      newNodes.push(
        encodeNode("Concat", node.name, inputs, node.outputs, axis),
      );
    } else if (node.opType === "Split" && node.outputs.length > GROUP) {
      const axis = node.ints.get("axis") ?? 0n;
      const sizesTensor = constants.get(node.inputs[1] ?? "");
      if (!sizesTensor)
        throw new Error(`Split ${node.name} has no constant sizes`);
      const sizes = int64Values(sizesTensor);
      if (sizes.length !== node.outputs.length)
        throw new Error(`Split ${node.name} sizes don't match its outputs`);
      const emitSplit = (
        source: string,
        name: string,
        items: { name: string; size: bigint }[],
      ) => {
        const bucketSize = Math.max(GROUP, Math.ceil(items.length / GROUP));
        const parts = groups(items, bucketSize);
        const outerSizes = fresh(`${node.name}_sizes`);
        newInitializers.push(
          encodeInt64Tensor(
            outerSizes,
            parts.map((part) =>
              part.reduce((sum, item) => sum + item.size, 0n),
            ),
          ),
        );
        const outerOutputs = parts.map((part) =>
          part.length === 1 ? (part[0]?.name ?? "") : fresh(output),
        );
        newNodes.push(
          encodeNode("Split", name, [source, outerSizes], outerOutputs, axis),
        );
        parts.forEach((part, index) => {
          if (part.length === 1) return;
          const middle = outerOutputs[index] ?? "";
          if (part.length <= GROUP) {
            const innerSizes = fresh(`${node.name}_sizes`);
            newInitializers.push(
              encodeInt64Tensor(
                innerSizes,
                part.map((item) => item.size),
              ),
            );
            newNodes.push(
              encodeNode(
                "Split",
                fresh(node.name),
                [middle, innerSizes],
                part.map((item) => item.name),
                axis,
              ),
            );
          } else {
            emitSplit(middle, fresh(node.name), part);
          }
        });
      };
      emitSplit(
        node.inputs[0] ?? "",
        node.name,
        node.outputs.map((name, index) => ({ name, size: sizes[index] ?? 0n })),
      );
    } else if (node.opType === "Sum" && node.inputs.length > 1) {
      let total = node.inputs[0] ?? "";
      node.inputs.slice(1).forEach((operand, index, rest) => {
        const next = index === rest.length - 1 ? output : fresh(output);
        newNodes.push(
          encodeNode("Add", fresh(node.name), [total, operand], [next]),
        );
        total = next;
      });
    } else newNodes.push(node.raw);
  }

  // Nodes stay in their original, topologically sorted order.
  const graph = concat([
    ...newNodes,
    ...graphFields
      .filter((field) => field.number !== GRAPH_NODE)
      .map((field) => field.raw),
    ...newInitializers,
  ]);
  return concat(
    modelFields.map((field) =>
      field.number === MODEL_GRAPH
        ? lengthField(MODEL_GRAPH, graph)
        : field.raw,
    ),
  );
}
