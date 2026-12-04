import { expect, test } from "@playwright/test";

for (const route of ["/home", "/markets"]) {
  test(`public ${route} recovers from stale market data immediately on reconnect`, async ({ page }) => {
    const now = new Date();
    await page.clock.install({ time: now });
    let attempts = 0;
    let fresh = false;
    await page.route("**/api/market", (request) => {
      attempts += 1;
      const ts = Math.floor(now.getTime() / 1000) - (fresh ? 0 : 100);
      return request.fulfill({ status: 200, json: {
        ok: true,
        markets: [{ sym: "BTC", price: fresh ? 65001 : 65000, chg: 1, high: 66000, low: 64000, vol: "1200", source: "provider" }],
        data: { BTC: { ts, source: "provider" } },
      } });
    });
    await page.route("**/api/kline?**", (request) => request.fulfill({ status: 200, json: { ok: true, klines: [] } }));

    await page.goto(route);
    const outage = route === "/home" ? page.getByText(/older than 90 seconds/i) : page.getByText("Market unavailable", { exact: true });
    await expect(outage).toBeVisible();
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 500));
    expect(attempts).toBe(1);
    await expect(page.getByText(/65,000/)).toHaveCount(0);

    fresh = true;
    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await expect(page.getByText(/65,001/).filter({ visible: true }).first()).toBeVisible();
    await expect(outage).toHaveCount(0);
    expect(attempts).toBe(2);
  });
}

for (const route of ["/home", "/markets"]) {
  test(`public ${route} stops showing old market quotes when a refresh times out`, async ({ page }) => {
    const now = new Date();
    await page.clock.install({ time: now });
    let attempts = 0;
    let releaseStalled: () => void = () => {};
    const hold = new Promise<void>(resolve => { releaseStalled = resolve; });
    await page.route("**/api/market", async (request) => {
      const attempt = ++attempts;
      if (attempt === 2) {
        await hold;
        await request.abort().catch(() => {});
        return;
      }
      const ts = Math.floor(now.getTime() / 1000);
      return request.fulfill({ status: 200, json: {
        ok: true,
        markets: [{ sym: "BTC", price: attempt === 1 ? 65000 : 65001, chg: 1, high: 66000, low: 64000, vol: "1200", source: "provider" }],
        data: { BTC: { ts, source: "provider" } },
      } });
    });

    try {
      await page.goto(route);
      await expect(page.getByText(/65,000/).filter({ visible: true }).first()).toBeVisible();
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 500));
      await page.clock.runFor(5_000);
      await expect.poll(() => attempts).toBe(2);

      // Cross the request deadline without running the next regular poll.
      await page.clock.runFor(10_010);
      const outage = route === "/home" ? page.getByText(/Market feed unavailable/i).first() : page.getByText("Market unavailable", { exact: true });
      await expect(outage).toBeVisible();
      await expect(page.getByText(/65,000/)).toHaveCount(0);
      expect(attempts).toBe(2);

      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.getByText(/65,001/).filter({ visible: true }).first()).toBeVisible();
    } finally {
      releaseStalled();
    }
  });
}

test("pair search lives in Markets and supports symbols, full pairs, and deep links",async ({page},info)=>{
  await page.route("**/api/market",route=>{
    const ts=Math.floor(Date.now()/1000);
    return route.fulfill({json:{ok:true,
      markets:[
        {sym:"BTC",price:65000,chg:1,high:66000,low:64000,vol:"1200",source:"provider"},
        {sym:"ETH",price:3700,chg:-1,high:3800,low:3600,vol:"1000",source:"provider"},
      ],
      data:{BTC:{ts,source:"provider"},ETH:{ts,source:"provider"}},
    }});
  });
  await page.route("**/api/kline?**",route=>route.fulfill({json:{ok:true,klines:[]}}));
  await page.goto("/home");
  const header=page.getByRole("banner");
  await expect(header.getByRole("searchbox")).toHaveCount(0);
  const mobile=info.project.name==="mobile-chromium";
  if(mobile) {
    await page.getByRole("navigation",{name:"Primary navigation"}).getByRole("link",{name:"Markets",exact:true}).click();
  } else {
    await expect(header.getByRole("link",{name:"Markets",exact:true})).toHaveAttribute("href","/markets");
    await page.keyboard.press("Control+k");
  }
  const main=page.getByTestId("public-market-page");
  const search=main.getByRole("searchbox",{name:"Search symbol"});
  await expect(search).toBeVisible();
  if(!mobile)await expect(search).toBeFocused();
  const btc=main.locator('a[href="/trade/BTCUSDT"]:visible');
  const eth=main.locator('a[href="/trade/ETHUSDT"]:visible');
  await expect(btc.first()).toBeVisible();
  await expect(eth.first()).toBeVisible();
  for(const value of ["btc/usdt","btc-usdt","ＢＴＣ／ＵＳＤＴ","Bitcoin"]){
    await search.fill(value);
    await expect(btc.first()).toBeVisible();
    await expect(eth).toHaveCount(0);
  }
  await search.fill("not-a-pair");
  await expect(main.getByText("No matching markets.",{exact:true})).toBeVisible();
  await expect(main.getByText("No market pairs are currently available.",{exact:true})).toHaveCount(0);
  await expect(main.getByText("Live market",{exact:true})).toBeVisible();
  await search.fill("");
  await expect(eth.first()).toBeVisible();
  await page.goto("/markets?q=eth%2Fusdt");
  await expect(search).toHaveValue("eth/usdt");
  await expect(eth.first()).toBeVisible();
  await expect(btc).toHaveCount(0);
});

test("a first transient outage recovers before announcing failure and still expires broken quotes", async ({ page }, info) => {
  const now=new Date();
  await page.clock.install({time:now});
  let attempts=0, fail=true;
  await page.route("**/api/market",route=>{
    attempts++;
    if(fail)return route.fulfill({status:503,json:{ok:false,code:"MARKET_DATA_UNAVAILABLE"}});
    const ts=Math.floor(now.getTime()/1000);
    return route.fulfill({json:{ok:true,markets:[{sym:"BTC",price:65003,high:66000,low:64000,chg:1,vol:"12500",source:"provider"}],data:{BTC:{ts,source:"provider"}}}});
  });
  await page.goto("/markets");
  const market=page.getByTestId("public-market-page");
  await expect(market.getByText("Connecting",{exact:true})).toBeVisible();
  await expect(market.getByText("Market unavailable",{exact:true})).toHaveCount(0);
  fail=false;
  await expect(market.getByText(/65,003/).filter({visible:true})).toBeVisible();
  expect(attempts).toBe(2);
  const mobile=info.project.name==="mobile-chromium";
  await expect(market.getByRole("table").filter({visible:true})).toHaveCount(mobile?0:1);
  if(!mobile){
    await expect(market.getByRole("columnheader",{name:"24h turnover (USDT)"})).toBeVisible();
    await expect(market.getByText("12.5K",{exact:true})).toBeVisible();
    await expect(market.getByRole("columnheader",{name:"Trending"})).toHaveCount(0);
  }
  fail=true;
  await page.clock.runFor(5_100);
  await expect(market.getByText("Market unavailable",{exact:true})).toBeVisible();
  await expect(market.getByText(/65,003/)).toHaveCount(0);
  fail=false;
  await market.getByRole("button",{name:"Retry",exact:true}).click();
  await expect(market.getByText(/65,003/).filter({visible:true})).toBeVisible();
});

test("navigation into Markets immediately reuses a recently verified home snapshot", async ({page},info) => {
  const now=new Date();
  await page.clock.install({time:now});
  let first=true, release!:()=>void, visited=false;
  const hold=new Promise<void>(resolve=>{release=resolve;});
  await page.route("**/api/market",async route=>{
    const price=first?65400:65401;
    if(!first){visited=true;await hold;}
    first=false;
    const ts=Math.floor(now.getTime()/1000);
    return route.fulfill({json:{ok:true,markets:[{sym:"BTC",price,high:66000,low:64000,chg:1,vol:"12500",source:"provider"}],data:{BTC:{ts,source:"provider"}}}});
  });
  await page.route("**/api/kline?**",route=>route.fulfill({json:{ok:true,klines:[]}}));
  try{
    await page.goto("/home");
    await expect(page.getByText(/65,400/).filter({visible:true}).first()).toBeVisible();
    const nav=info.project.name==="mobile-chromium"?page.getByRole("navigation",{name:"Primary navigation"}):page.getByRole("banner");
    await nav.getByRole("link",{name:"Markets",exact:true}).click();
    const market=page.getByTestId("public-market-page");
    await expect(market.getByText(/65,400/).filter({visible:true})).toBeVisible();
    await expect.poll(()=>visited).toBe(true);
    await expect(market.getByText("Market unavailable",{exact:true})).toHaveCount(0);
    release();
    await expect(market.getByText(/65,401/).filter({visible:true})).toBeVisible();
  }finally{release();}
});
