import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("the initial page and install dialog meet WCAG AA checks", async ({
  page,
}) => {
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
  await page.getByRole("button", { name: "Install app", exact: true }).click();
  const dialogAudit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(
    dialogAudit.violations.map((item) => ({
      rule: item.id,
      elements: item.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
});
