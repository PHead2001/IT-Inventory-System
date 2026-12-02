import { expect, type Locator } from '@playwright/test';

// Advanced history filters start collapsed unless the URL already applies one.
// Open them only when collapsed so a second call never closes the section.
export async function openMoreHistoryFilters(form: Locator) {
  const more = form.locator('summary', { hasText: 'More filters' });
  await expect(more).toHaveAttribute('aria-expanded', /^(true|false)$/);
  if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
}
