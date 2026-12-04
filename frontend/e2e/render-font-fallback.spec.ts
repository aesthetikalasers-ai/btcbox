import { expect, test } from "@playwright/test";

test("market quotes paint in fallback fonts while the font stylesheet is still pending",async ({page},info)=>{
  const phone=info.project.use.isMobile===true;
  await page.setViewportSize({width:phone?390:1024,height:820});
  let fontRequests=0;
  let releaseFont!:()=>void;
  const waitForFont=new Promise<void>(resolve=>{releaseFont=resolve;});
  await page.route("https://fonts.googleapis.com/**",async route=>{
    fontRequests++;
    await waitForFont;
    await route.fulfill({contentType:"text/css",body:"/* optional fonts are unavailable on this connection */"});
  });
  await page.route("**/api/market",route=>{
    const ts=Math.floor(Date.now()/1000);
    return route.fulfill({json:{ok:true,markets:[
      {sym:"BTC",price:65011,low:64000,high:66000,chg:1.2,vol:"50000",source:"provider"},
      {sym:"PEPE",price:.00001234,low:.000011,high:.000014,chg:0,vol:"5000",source:"provider"},
    ],data:{BTC:{ts,source:"provider"},PEPE:{ts,source:"provider"}}}});
  });
  try{
    await page.goto("/markets",{waitUntil:"commit"});
    const panel=page.getByTestId(phone?"mobile-market-list":"desktop-market-table");
    await expect(panel.getByText("65,011.00",{exact:true})).toBeVisible({timeout:5000});
    await expect(panel.getByText("0.00001234",{exact:true})).toBeVisible();
    await expect.poll(()=>fontRequests).toBe(1);
    const search=page.getByRole("searchbox",{name:"Search symbol"});
    const before=(await search.boundingBox())!;
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
    releaseFont();
    const link=page.locator("#btcbox-optional-web-fonts");
    await expect.poll(()=>link.evaluate(node=>(node as HTMLLinkElement).sheet!==null)).toBe(true);
    await expect(panel.getByText("65,011.00",{exact:true})).toBeVisible();
    const after=(await search.boundingBox())!;
    expect(Math.abs(before.y-after.y)).toBeLessThanOrEqual(1);
  }finally{releaseFont();}
});
