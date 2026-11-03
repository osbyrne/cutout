import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("the initial page meets WCAG AA checks", async ({ page }) => {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "Background remover", exact: true }),
  ).toBeVisible();
  const pageAudit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(
    pageAudit.violations.map((item) => ({
      rule: item.id,
      elements: item.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
});
