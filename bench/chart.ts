/**
 * Turns benchmark CSV into the README chart and a markdown summary table.
 *
 *   bun bench/chart.ts [results.csv] [chart.svg]
 */
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

const input =
  process.argv[2] ??
  join(
    "bench/results",
    (await readdir("bench/results")).find((name) => name.endsWith(".csv")) ??
      "",
  );
const output = process.argv[3] ?? "docs/benchmarks/batch-throughput.svg";

type Row = Record<string, string>;
const [header, ...lines] = (await readFile(input, "utf8")).trim().split("\n");
if (!header) throw new Error(`${input} is empty`);
const columns = header.split(",");
const rows: Row[] = lines.map((line) => {
  const values = line.split(",").map((value) => value.replace(/^"|"$/g, ""));
  return Object.fromEntries(
    columns.map((column, i) => [column, values[i] ?? ""]),
  );
});
const first = rows[0];
if (!first) throw new Error(`${input} has no results`);
const cores = Number(first.cores);

type Stat = { mean: number; min: number; max: number; n: number };
const stat = (values: number[]): Stat => ({
  mean: values.reduce((sum, value) => sum + value, 0) / values.length,
  min: Math.min(...values),
  max: Math.max(...values),
  n: values.length,
});

const sets = [...new Set(rows.map((row) => row.set ?? ""))];
const setInfo = new Map(
  sets.map((set) => {
    const row = rows.find((candidate) => candidate.set === set);
    const mp = (Number(row?.width) * Number(row?.height)) / 1e6;
    return [set, { mp, images: Number(row?.images) }];
  }),
);
const configKey = (row: Row) => `${row.workers}x${row.threads_per_worker}`;
const configs = [...new Set(rows.map(configKey))]
  .map((key) => {
    const [workers = 0, threads = 0] = key.split("x").map(Number);
    return { key, workers, threads };
  })
  .sort(
    (a, b) =>
      Number(b.threads === cores) - Number(a.threads === cores) ||
      a.workers - b.workers ||
      b.threads - a.threads,
  );
const results = new Map(
  configs.map(({ key }) => [
    key,
    new Map(
      sets.map((set) => {
        const matching = rows.filter(
          (row) => configKey(row) === key && row.set === set,
        );
        const numbers = (column: string) =>
          stat(matching.map((row) => Number(row[column])));
        return [
          set,
          {
            throughput: numbers("images_per_min"),
            inference: numbers("inference_ms"),
            memory: numbers("peak_rss_extra_mb"),
          },
        ];
      }),
    ),
  ]),
);

// The configuration the app currently picks on a machine with this many cores:
// one worker per 3 cores (at most 3), each using every core.
const currentKey = `${Math.max(1, Math.min(3, Math.floor(cores / 3)))}x${cores}`;
const get = (key: string, set: string) => {
  const value = results.get(key)?.get(set);
  if (!value) throw new Error(`Missing ${key} ${set}`);
  return value;
};
const best = new Map(
  sets.map((set) => [
    set,
    configs.reduce((top, config) =>
      get(config.key, set).throughput.mean > get(top.key, set).throughput.mean
        ? config
        : top,
    ).key,
  ]),
);

const label = (workers: number, threads: number) =>
  `${workers} ${workers === 1 ? "worker" : "workers"} × ${threads} ${threads === 1 ? "thread" : "threads"}`;
const setLabel = (set: string) => {
  const info = setInfo.get(set);
  return `${info?.mp.toFixed(1)} MP photos`;
};
const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---- SVG ----
const width = 760;
const left = 196;
const right = 64;
const bar = 12;
const gap = 2;
const rowHeight = sets.length * bar + (sets.length - 1) * gap + 14;
const groupHeading = 30;
const top = 112;
const groups = [
  {
    title: `Every worker uses all ${cores} threads`,
    configs: configs.filter((config) => config.threads === cores),
  },
  {
    title: "Threads split across workers",
    configs: configs.filter((config) => config.threads !== cores),
  },
].filter((group) => group.configs.length);
const plotHeight =
  groups.length * groupHeading +
  groups.reduce((sum, group) => sum + group.configs.length * rowHeight, 0);
const axisY = top + plotHeight + 6;
const height = axisY + 52;
const maxValue = Math.max(
  ...configs.flatMap(({ key }) =>
    sets.map((set) => get(key, set).throughput.max),
  ),
);
const step = 5;
const domain = Math.ceil(maxValue / step) * step;
const x = (value: number) => left + (value / domain) * (width - left - right);
const series = ["series-1", "series-2"];

const parts: string[] = [];
const runCount = Math.min(
  ...configs.flatMap(({ key }) =>
    sets.map((set) => get(key, set).throughput.n),
  ),
);
const text = (px: number, py: number, content: string, attributes = "") =>
  parts.push(
    `<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" ${attributes}>${escape(content)}</text>`,
  );

text(
  24,
  36,
  `Batch throughput on ${first.cpu} (${cores} cores, ${first.memory_gb} GB)`,
  'class="title"',
);
text(
  24,
  58,
  `Images per minute, mean of ${runCount} ${runCount === 1 ? "run" : "runs"}; whiskers show the slowest and fastest run. Higher is better.`,
  'class="subtitle"',
);
// Legend
let legendX = 24;
sets.forEach((set, index) => {
  parts.push(
    `<rect x="${legendX}" y="76" width="12" height="12" rx="3" class="${series[index]}"/>`,
  );
  const name = `${setLabel(set)} (${setInfo.get(set)?.images} per batch)`;
  text(legendX + 18, 86.5, name, 'class="legend"');
  legendX += 18 + name.length * 6.4 + 24;
});

// Gridlines and ticks
for (let value = 0; value <= domain; value += step) {
  parts.push(
    `<line x1="${x(value)}" x2="${x(value)}" y1="${top}" y2="${axisY - 6}" class="${value === 0 ? "baseline" : "grid"}"/>`,
  );
  text(
    x(value),
    axisY + 12,
    String(value),
    'class="tick" text-anchor="middle"',
  );
}
text(
  x(domain / 2),
  axisY + 34,
  "Images per minute",
  'class="axis-title" text-anchor="middle"',
);

let y = top;
for (const group of groups) {
  text(24, y + 20, group.title, 'class="group"');
  y += groupHeading;
  for (const config of group.configs) {
    const current = config.key === currentKey;
    const rowLabel = label(config.workers, config.threads);
    const center = y + (rowHeight - 14) / 2 + 7;
    text(
      left - 14,
      center + (current ? -2 : 4),
      rowLabel,
      'class="row" text-anchor="end"',
    );
    if (current)
      text(
        left - 14,
        center + 12,
        "the app’s current setting",
        'class="note" text-anchor="end"',
      );
    sets.forEach((set, index) => {
      const { throughput } = get(config.key, set);
      const barY = y + 7 + index * (bar + gap);
      const end = x(throughput.mean);
      const start = x(0) + 1;
      // Square at the baseline, 4px rounded data end.
      parts.push(
        `<path class="${series[index]}" d="M${start},${barY} H${end - 4} a4,4 0 0 1 4,4 V${barY + bar - 4} a4,4 0 0 1 -4,4 H${start} Z"><title>${escape(`${rowLabel}, ${setLabel(set)}: ${throughput.mean.toFixed(1)} images/min (runs ${throughput.min.toFixed(1)}–${throughput.max.toFixed(1)})`)}</title></path>`,
      );
      const mid = barY + bar / 2;
      parts.push(
        `<line class="whisker" x1="${x(throughput.min)}" x2="${x(throughput.max)}" y1="${mid}" y2="${mid}"/>`,
        `<line class="whisker" x1="${x(throughput.min)}" x2="${x(throughput.min)}" y1="${mid - 3}" y2="${mid + 3}"/>`,
        `<line class="whisker" x1="${x(throughput.max)}" x2="${x(throughput.max)}" y1="${mid - 3}" y2="${mid + 3}"/>`,
      );
      if (current || best.get(set) === config.key)
        text(
          Math.max(end, x(throughput.max)) + 6,
          mid + 4,
          throughput.mean.toFixed(1),
          'class="value"',
        );
    });
    y += rowHeight;
  }
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="chart-title chart-desc">
<title id="chart-title">Batch throughput by workers and threads on ${escape(first.cpu ?? "")}</title>
<desc id="chart-desc">${escape(
  configs
    .map(
      ({ key, workers, threads }) =>
        `${label(workers, threads)}: ${sets.map((set) => `${setLabel(set)} ${get(key, set).throughput.mean.toFixed(1)}`).join(", ")} images per minute`,
    )
    .join(". "),
)}.</desc>
<style>
  text { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  .title { font-size: 17px; font-weight: 600; }
  .subtitle, .legend, .tick, .axis-title { font-size: 12px; }
  .note { font-size: 11px; }
  .tick, .value { font-variant-numeric: tabular-nums; }
  .group { font-size: 12px; font-weight: 600; }
  .row { font-size: 12.5px; }
  .value { font-size: 12px; font-weight: 600; }
  .grid, .baseline { stroke-width: 1; }
  .whisker { stroke-opacity: 0.55; stroke-width: 1.25; }
  .surface { fill: #ffffff; }
  .title, .group, .row, .value { fill: #191919; }
  .subtitle, .legend, .tick, .axis-title, .note { fill: #666666; }
  .grid { stroke: #e7e7e7; }
  .baseline { stroke: #c2c2c2; }
  .whisker { stroke: #191919; }
  .series-1 { fill: #257de0; }
  .series-2 { fill: #f47230; }
  @media (prefers-color-scheme: dark) {
    .surface { fill: #191919; }
    .title, .group, .row, .value { fill: #efefef; }
    .subtitle, .legend, .tick, .axis-title, .note { fill: #9c9c9c; }
    .grid { stroke: #303030; }
    .baseline { stroke: #474747; }
    .whisker { stroke: #efefef; }
    .series-1 { fill: #338ced; }
    .series-2 { fill: #e76624; }
  }
</style>
<rect class="surface" width="${width}" height="${height}" rx="12"/>
${parts.join("\n")}
</svg>
`;
await mkdir(dirname(output), { recursive: true });
await writeFile(output, svg);

// ---- Markdown table ----
const table = [
  `| Workers × threads | ${sets.map((set) => `${setLabel(set)}: images/min (range)`).join(" | ")} | ${sets.map((set) => `${setLabel(set)}: inference per image`).join(" | ")} | Peak extra memory (${setLabel(sets.at(-1) ?? "")}) |`,
  `| --- | ${sets.map(() => "--:").join(" | ")} | ${sets.map(() => "--:").join(" | ")} | --: |`,
  ...configs.map(({ key, workers, threads }) => {
    const name = `${workers} × ${threads}${key === currentKey ? " (current app setting)" : ""}`;
    const cells = sets.map((set) => {
      const { throughput } = get(key, set);
      const value = throughput.mean.toFixed(1);
      const bold = best.get(set) === key ? `**${value}**` : value;
      return `${bold} (${throughput.min.toFixed(1)}–${throughput.max.toFixed(1)})`;
    });
    const inference = sets.map(
      (set) => `${(get(key, set).inference.mean / 1000).toFixed(2)} s`,
    );
    const memory = get(key, sets.at(-1) ?? "").memory;
    return `| ${name} | ${cells.join(" | ")} | ${inference.join(" | ")} | ${(memory.mean / 1024).toFixed(1)} GB (${(memory.min / 1024).toFixed(1)}–${(memory.max / 1024).toFixed(1)}) |`;
  }),
].join("\n");
console.log(table);
console.log(`\nWrote ${output} from ${input} (${rows.length} runs).`);
