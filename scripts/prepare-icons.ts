import { mkdir } from "node:fs/promises";
import { Resvg } from "@resvg/resvg-js";

const directory = new URL("../public/icons/", import.meta.url);
await mkdir(directory, { recursive: true });
const svg = await Bun.file(
  new URL("../public/icon.svg", import.meta.url),
).text();
for (const [name, size] of [
  ["icon-192", 192],
  ["icon-512", 512],
  ["apple-touch-icon", 180],
  ["maskable-512", 512],
] satisfies [string, number][]) {
  const content = name.startsWith("maskable")
    ? svg
        .replace('rx="120"', 'rx="0"')
        .replace(
          "<g fill=",
          '<g transform="translate(76.8 76.8) scale(.7)" fill=',
        )
    : svg;
  await Bun.write(
    new URL(`${name}.png`, directory),
    new Resvg(content, { fitTo: { mode: "width", value: size } })
      .render()
      .asPng(),
  );
}
