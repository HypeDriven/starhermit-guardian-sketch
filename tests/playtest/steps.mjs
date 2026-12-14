export default async ({ page, shot, key, click, drag }) => {
  await shot('title');
  await key('Tab'); await shot('tab1');
  await key('Enter', 1500); await shot('setup');
  await key('Enter', 2500); await shot('game');
  await drag([[500,400],[720,400],[940,400]]); await shot('drawn');
  await key('r', 3000); await shot('storm');
  await page.waitForTimeout(8000); await shot('end');
};
