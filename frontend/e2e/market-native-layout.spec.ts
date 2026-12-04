import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

async function quotes(page: Page, hold?: Promise<void>) {
  const symbols=["BTC","ETH","PEPE","SOL","XRP","DOGE","ADA","TRX","LINK","AVAX","DOT","LTC","ATOM","NEAR","UNI","BCH","ETC","SUI"];
  return page.route("**/api/market",async route=>{
    if(hold)await hold;
    const ts=Math.floor(Date.now()/1000);
    const markets=symbols.map((sym,i)=>{
      const price=i===1?64001:i===2?0.00001234:6500-i*200;
      return {sym,price,high:price*1.1,low:price*.9,chg:i===0?0:i===1?-2:3,vol:String(40000-i*500),source:"provider"};
    });
    return route.fulfill({json:{ok:true,markets,data:Object.fromEntries(symbols.map(sym=>[sym,{ts,source:"provider"}]))}});
  });
}

test("phone quote row opens the pair, while the separate star only favorites it",async ({page},info)=>{
  test.skip(info.project.name!=="mobile-chromium","touch viewport and swipe");
  await page.setViewportSize({width:320,height:640});
  await quotes(page);
  await page.goto("/markets");
  const main=page.getByRole("main");
  const list=main.getByTestId("mobile-market-list");
  await expect(list).toBeVisible();
  await expect(main.getByTestId("desktop-market-table")).toBeHidden();
  const sort=main.getByRole("combobox",{name:"Sort by"});
  const filters=main.getByRole("group",{name:"Spot markets"});
  const [sortBox,filterBox]=await Promise.all([sort.boundingBox(),filters.boundingBox()]);
  expect(sortBox!.height).toBeGreaterThanOrEqual(43);
  expect(sortBox!.y).toBeGreaterThanOrEqual(filterBox!.y-3);
  expect(sortBox!.y).toBeLessThan(filterBox!.y+filterBox!.height);
  expect(await main.getByRole("searchbox").evaluate(el=>getComputedStyle(el).fontSize)).toBe("16px");
  await expect(list.locator('a[href="/trade/PEPEUSDT"] .market-price')).toHaveText("0.00001234");
  await expect(list.locator('a[href="/trade/BTCUSDT"] [data-direction]')).toHaveAttribute("data-direction","flat");
  const star=list.getByRole("button",{name:"Add to favorites BTC",exact:true});
  await expect(star).toHaveCount(1);
  expect((await star.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await star.tap();
  await expect(page).toHaveURL(/\/markets$/);
  await expect(list.getByRole("button",{name:"Remove from favorites BTC",exact:true})).toHaveAttribute("aria-pressed","true");
  await sort.selectOption("price");
  await expect(list.getByRole("link").first()).toHaveAttribute("href","/trade/ETHUSDT");

  const client=await page.context().newCDPSession(page);
  const nav=page.getByRole("navigation",{name:"Primary navigation"});
  const dock=(await nav.boundingBox())!.y;
  await client.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:100,y:dock-30}]});
  for(let i=1;i<=5;i++){
    await client.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:100,y:dock-30-64*i}]});
    await new Promise(resolve=>setTimeout(resolve,16));
  }
  await client.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  await expect.poll(()=>main.evaluate(e=>e.scrollTop)).toBeGreaterThan(60);
  const tail=list.getByRole("link").last();
  await tail.scrollIntoViewIfNeeded();
  const tailBox=(await tail.boundingBox())!;
  expect(tailBox.y+tailBox.height).toBeLessThanOrEqual(dock+1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(320);
  await main.evaluate(el=>el.scrollTop=0);
  await list.locator('a[href="/trade/ETHUSDT"] .market-price').tap();
  await expect(page).toHaveURL(/\/trade\/ETHUSDT$/);
});

test("desktop renders a full keyboard-sortable table with one active sort header",async ({page},info)=>{
  test.skip(info.project.name!=="desktop-chromium","desktop controls");
  await page.setViewportSize({width:1024,height:850});
  await quotes(page);
  await page.goto("/markets");
  const main=page.getByRole("main");
  const table=main.getByTestId("desktop-market-table");
  await expect(table).toBeVisible();
  await expect(main.getByTestId("mobile-market-list")).toBeHidden();
  await expect(table.getByRole("columnheader")).toHaveCount(7);
  await expect(table.getByRole("columnheader",{name:"24h turnover (USDT)"})).toHaveAttribute("aria-sort","descending");
  const price=table.getByRole("button",{name:"Last price",exact:true});
  await price.focus();
  await page.keyboard.press("Enter");
  await expect(table.getByRole("columnheader",{name:"Last price"})).toHaveAttribute("aria-sort","descending");
  await expect(table.locator("[aria-sort]")).toHaveCount(1);
  await expect(table.locator("tbody tr").first()).toContainText("ETH");
  await expect(main.getByRole("combobox",{name:"Sort by"})).toHaveValue("price");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(1024);
  const search=main.getByRole("searchbox",{name:"Search symbol"});
  await main.focus();
  await page.keyboard.press("Control+k");
  await expect(search).toBeFocused();
  await search.fill("PEPE/USDT");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(table.locator("tbody tr")).toContainText("0.00001234");
});

test("connecting text is static and the blue indicator is absent",async ({page})=>{
  let release!:()=>void;
  await quotes(page,new Promise<void>(resolve=>{release=resolve;}));
  await page.goto("/markets",{waitUntil:"domcontentloaded"});
  try{
    const status=page.getByTestId("public-market-page").getByText("Connecting",{exact:true});
    await expect(status).toBeVisible();
    await expect(status.locator('span[aria-hidden="true"]')).toHaveCount(0);
  }finally{release();}
  await expect(page.getByTestId("public-market-page").getByText("Live market",{exact:true})).toBeVisible();
});

const languages = [
  ["en","en-US"],["zh-CN","zh-CN"],["ja","ja-JP"],["es","es-ES"],
  ["pt","pt-PT"],["it","it-IT"],["de","de-DE"],
] as const;

function localeDictionary(key:string):Record<string,string>{
  return JSON.parse(readFileSync(new URL("../src/lib/locales/"+key+".json",import.meta.url),"utf8"));
}

for(const [code,locale] of languages){
  test("localized Markets uses "+code+" labels, numbers, and safe widths",async ({page},info)=>{
    const mobile=info.project.name==="mobile-chromium";
    const width=mobile?320:768;
    const words=localeDictionary(code);
    await page.addInitScript(language=>localStorage.setItem("btcbox-language",language),code);
    await page.setViewportSize({width,height:720});
    await quotes(page);
    await page.goto("/markets");
    await expect(page.locator("html")).toHaveAttribute("lang",locale);
    const main=page.getByRole("main");
    const region=main.getByTestId(mobile?"mobile-market-list":"desktop-market-table");
    await expect(region).toBeVisible();
    await expect(main.getByRole("heading",{name:words["Markets"],exact:true})).toBeVisible();
    await expect(main.getByRole("searchbox",{name:words["Search symbol"],exact:true})).toBeVisible();
    const sort=main.getByRole("combobox",{name:words["Sort by"],exact:true});
    await expect(sort).toBeVisible();
    await expect(sort.locator("option[value=volume]")).toHaveText(words["24h turnover (USDT)"]);
    await sort.selectOption("price");
    const quote=region.locator(".market-price").first();
    await expect(quote).toHaveText(new Intl.NumberFormat(locale,{minimumFractionDigits:2,maximumFractionDigits:2}).format(64001));
    const star=region.getByRole("button",{name:words["Add to favorites"]+" ETH",exact:true});
    await star.click();
    await expect(region.getByRole("button",{name:words["Remove from favorites"]+" ETH",exact:true})).toHaveAttribute("aria-pressed","true");
    const favorites=main.getByRole("button",{name:words["Favorites"],exact:true});
    await favorites.click();
    await expect(region.locator(".market-price")).toHaveCount(1);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(width);
    if(mobile){
      const controls=main.getByRole("group",{name:words["Spot markets"]});
      const box=(await controls.boundingBox())!;
      const sortBox=(await sort.boundingBox())!;
      expect(box.x+box.width).toBeLessThanOrEqual(sortBox.x+1);
      expect(sortBox.x+sortBox.width).toBeLessThanOrEqual(width);
    }else{
      const overflow=await region.getByRole("columnheader").evaluateAll(els=>els.filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.textContent));
      expect(overflow,"Translated headers must wrap within their columns").toEqual([]);
    }
    if(code==="ja"){
      const stack=await quote.evaluate(el=>getComputedStyle(el).fontFamily);
      expect(stack.indexOf("Noto Sans JP")).toBeLessThan(stack.indexOf("Noto Sans SC"));
    }
  });
}

test("changing the visible language preserves market search and sort",async ({page})=>{
  const de=localeDictionary("de");
  const ja=localeDictionary("ja");
  await quotes(page);
  await page.goto("/markets?q=ETH%2FUSDT");
  const main=page.getByRole("main");
  await main.getByRole("combobox",{name:"Sort by",exact:true}).selectOption("price");
  await page.getByRole("button",{name:"Language",exact:true}).click();
  await page.getByRole("option",{name:/Deutsch/}).click();
  await expect(page.locator("html")).toHaveAttribute("lang","de-DE");
  await expect(main.getByRole("searchbox",{name:de["Search symbol"]})).toHaveValue("ETH/USDT");
  await expect(main.getByRole("combobox",{name:de["Sort by"]})).toHaveValue("price");
  await page.getByRole("button",{name:de["Language"],exact:true}).click();
  await page.getByRole("option",{name:/日本語/}).click();
  await expect(page.locator("html")).toHaveAttribute("lang","ja-JP");
  await expect(main.getByRole("searchbox",{name:ja["Search symbol"]})).toHaveValue("ETH/USDT");
  await expect(main.getByRole("combobox",{name:ja["Sort by"]})).toHaveValue("price");
});
