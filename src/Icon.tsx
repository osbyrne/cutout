const paths = {
  brush:
    "m14 6 4 4m-9 5L19 3l3 3L10 16M9 15c-3-2-5 0-5 3 0 1-1 2-2 2 3 2 9 1 8-4Z",
  undo: "M9 4 4 9l5 5M4 9h10a6 6 0 0 1 0 12h-3",
  scissors:
    "M6 6l12 12M6 18l5-5m2-2 5-5M7.5 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm0 12a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z",
  folder:
    "M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  upload: "M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4",
  paste:
    "M9 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3M9 3h6v4H9zM8 12h8m-8 4h5",
  copy: "M9 9h12v12H9zM15 5V3H3v12h2",
  download: "M12 3v13m-5-5 5 5 5-5M4 17v4h16v-4",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  lock: "M6 10h12v11H6zM8 10V6a4 4 0 0 1 8 0v4m-4 5v2",
  sparkle: "m12 2 2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5L12 2Z",
  image: "M3 3h18v18H3zM3 16l5-5 5 5 3-3 5 5M15 7h.01",
  check: "m5 12 4 4L19 6",
  close: "m6 6 12 12M6 18 18 6",
  chevrons: "m8 8-4 4 4 4m8-8 4 4-4 4",
  info: "M12 11v6m0-10h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  github:
    "M9 19c-4 1-4-2-6-2m12 5v-4a3.4 3.4 0 0 0-1-3c3-.3 6-1.5 6-6a4.7 4.7 0 0 0-1.3-3.3A4.3 4.3 0 0 0 18.6 2S17.4 1.7 15 3a11.5 11.5 0 0 0-6 0C6.6 1.7 5.4 2 5.4 2a4.3 4.3 0 0 0-.1 3.7A4.7 4.7 0 0 0 4 9c0 4.5 3 5.7 6 6a3.4 3.4 0 0 0-1 3v4",
} satisfies Record<string, string>;

export function Icon(props: { name: keyof typeof paths; class?: string }) {
  return (
    <svg
      class={props.class}
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={paths[props.name]} />
    </svg>
  );
}
