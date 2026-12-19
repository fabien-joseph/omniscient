import { expect, mapsTest as test } from './fixtures.js';

test('shows stale project map and starts an update conversation', async ({ page }) => {
  await page.goto('/');

  const row = page.getByTestId('map-row').filter({ hasText: 'Orders' });
  await expect(row).toBeVisible();

  await row.getByTestId('map-update').click();

  await expect(
    page.getByTestId('conversation-item').filter({ hasText: 'Update the map of Orders' }),
  ).toBeVisible();

  const userMessage = page.getByTestId('user-message');
  await expect(userMessage).toContainText(
    'Update the knowledge base map of Orders from its main branch.',
  );
  await expect(userMessage).not.toContainText('omniscient_map_check');
});
