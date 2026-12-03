import { expect, test, type Page } from "@playwright/test";

type Mode = "normal" | "lost" | "lost-then-denied" | "rejected" | "history-rejected";
type Intent = { client_order_id: string; qty: string; price: string; symbol: string; side: string };
type Cancellation = { order_id: string; client_cancel_id: string };
type Row = { order_id: string; client_order_id: string; quantity: string; remaining_quantity: string; price: string; symbol: string; side: string; status: string };
async function setup(page: Page, orderMode: Mode, cancelMode: Mode) {
 const intents:Intent[]=[];
 const cancellations:Cancellation[]=[];
 let rows:Row[]=[];
 const snapshot=Math.floor(Date.now()/1000);
 const unauthorizedMethods:string[]=[];
 await page.route("**/*",async r=>{
  const u=new URL(r.request().url());
  const method=r.request().method();
  if(u.origin!=="http://127.0.0.1:4173") return r.abort();
  if(!u.pathname.startsWith("/api/")) return method==="GET"?r.continue():r.abort();
  const json=(data:unknown,status=200)=>r.fulfill({json:data,status});
  if(method==="POST"&&u.pathname==="/api/order"){
    const order=r.request().postDataJSON() as Intent;
    intents.push(order);
    if(orderMode==="rejected") return json({ok:false,code:"ORDER_REJECTED",msg:"Order validation failed. Please check trading pair rules, available balance, and request parameters."},400);
    if(orderMode==="lost-then-denied"&&intents.length===2) return json({ok:false,code:"ACCOUNT_FROZEN"},403);
    let row=rows.find(x=>x.client_order_id===order.client_order_id);
    const duplicate=!!row;
    if(!row){row={order_id:`synthetic-${rows.length+1}`,client_order_id:order.client_order_id,quantity:order.qty,remaining_quantity:order.qty,price:order.price,side:order.side,symbol:order.symbol,status:"open"};rows=[row,...rows];}
    if((orderMode==="lost"||orderMode==="lost-then-denied")&&intents.length===1)return r.abort("timedout");
    return json({ok:true,...row,duplicate});
  }
  if(method==="POST"&&u.pathname==="/api/order/cancel"){
    const cancel=r.request().postDataJSON() as Cancellation;
    cancellations.push(cancel);
    const row=rows.find(x=>x.order_id===cancel.order_id);
    if(!row)return json({ok:false,code:"ORDER_NOT_FOUND"},404);
    if(cancelMode==="rejected")return json({ok:false,code:"CANCEL_REJECTED",msg:"Cancel failed. Please check the order status."},400);
    if(cancelMode==="history-rejected"){row.status="rejected";return json({ok:true,order_id:row.order_id,status:"cancelled",duplicate:false});}
    const duplicate=row.status==="cancelled";
    row.status="cancelled";
    if(cancelMode==="lost"&&cancellations.length===1)return r.abort("timedout");
    return json({ok:true,order_id:row.order_id,status:row.status,duplicate});
  }
  if(method!=="GET"){unauthorizedMethods.push(u.pathname);return r.abort();}
  switch(u.pathname){
    case "/api/auth-client-config":return json({ok:true,supabase_url:"https://btcbox-test.invalid",publishable_key:"isolated-fixture",google_enabled:false,wallet_enabled:false});
    case "/api/account":return json({ok:true,uid:"synthetic-flow",username:"mock_trader",has_login_password:true,unpriced_assets:[],balances:{USDT:{free:intents.length?"10":"25000",frozen:"0"},BTC:{free:"0.15",frozen:"0"}},kyc:{status:"approved"}});
    case "/api/market/pairs": return json({ok:true,markets:[{symbol:"BTCUSDT",base_asset:"BTC",quote_asset:"USDT",enabled:true,trading_enabled:true,price_tick:"0.01",quantity_step:"0.001",min_quantity:"0.001",min_notional:"1"}]});
    case "/api/market": {const row={price:65000,high:66000,low:64000,vol:"1000",chg:1,ts:snapshot,providerTs:snapshot,source:"coinbase"};return json({ok:true,source:"coinbase",markets:[{sym:"BTC",name:"Bitcoin",...row}],data:{BTC:row}});}
    case "/api/depth":return json({ok:true,source:"coinbase",snapshotTs:snapshot,asks:[["65001","1"]],bids:[["64999","1"]]});
    case "/api/trading/status":return json({ok:true,spot_order_entry_enabled:true,spot_cancel_enabled:true,supported_order_types:["limit"]});
    case "/api/orders":return json({ok:true,orders:rows,has_more:false,next_cursor:null});
    case "/api/kline":return json({ok:true,source:"coinbase",klines:[{time:(snapshot-60)*1000,open:65000,high:65005,low:64990,close:65001,volume:1}]});
    case "/api/config":return json({ok:true});
    default:return json({ok:false},503);
  }
 });
 await page.goto("/trade/BTCUSDT");
 const form=page.locator("#trade-entry form");
 await expect(form.getByLabel("Limit price (USDT)")).toHaveValue("65000");
 await expect(form.getByLabel("Quantity · BTC")).toBeEnabled();
 return {form,intents,cancellations,rows:()=>rows,updateFirst:(status:string,remaining_quantity:string)=>{rows=[{...rows[0],status,remaining_quantity},...rows.slice(1)];},unauthorizedMethods};
}

test("trade interaction QA spot status: confirmation, confirmed open order, and cancelled order history",async({page})=>{
 const f=await setup(page,"normal","normal");
 await f.form.getByLabel("Quantity · BTC").fill("0.02");
 const button=f.form.getByRole("button",{name:"Buy BTC",exact:true});
 await button.click();
 const dialog=page.getByRole("dialog",{name:"Confirm order"});
 await expect(dialog).toBeVisible();
 await expect(dialog.getByText("BTC/USDT")).toBeVisible();
 await expect(dialog.getByText("0.02",{exact:true})).toBeVisible();
 expect(f.intents).toHaveLength(0);
 await dialog.getByRole("button",{name:"Cancel",exact:true}).last().click();
 await expect(dialog).toBeHidden();
 expect(f.intents).toHaveLength(0);
 await button.click();
 await dialog.getByRole("button",{name:"Confirm buy"}).click();
 await expect(page.getByText("Limit order accepted and confirmed in order history.")).toBeVisible();
 const row=page.locator("#trade-orders .spot-order-row");
 await expect(row).toContainText("open");
 expect(f.rows()).toHaveLength(1);
 await row.getByRole("button",{name:"Cancel",exact:true}).click();
 await expect(page.getByText("Order cancellation confirmed in order history.")).toBeVisible();
 await expect(row).toHaveCount(0);
 await page.goto("/orders");
 await expect(page.getByText(/^cancel(l)?ed$/i).filter({visible:true}).first()).toBeVisible();
 expect(f.cancellations).toHaveLength(1);
 expect(f.unauthorizedMethods).toEqual([]);
});

test("trade interaction QA spot status: network loss after submit and cancel preserves IDs and does not duplicate the order",async({page})=>{
 const f=await setup(page,"lost","lost");
 await f.form.getByLabel("Quantity · BTC").fill("0.01");
 await f.form.getByRole("button",{name:"Buy BTC",exact:true}).click();
 await expect(page.getByText("Order result is unconfirmed. Keep the same request ID and check order history before retrying.")).toBeVisible();
 const desktop=test.info().project.name==="desktop-chromium";
 const retry=f.form.getByRole("button",{name:"Retry same order"});
 await expect(retry).toBeVisible();
 await page.reload();
 await expect(retry).toBeEnabled();
 const quantity=f.form.getByLabel("Quantity · BTC");
 const price=f.form.getByLabel("Limit price (USDT)");
 await expect(quantity).toBeDisabled();
 await expect(quantity).toHaveValue("0.01");
 await expect(price).toBeDisabled();
 await expect(price).toHaveValue("65000");
 const level=page.locator(desktop?'.term-col--book button[data-side="ask"]':'#trade-depth .spot-book-row[data-side="ask"]').first();
 await expect(level).toBeVisible();
 if(desktop) await expect(level).toBeDisabled();
 else await level.click();
 await expect(price).toHaveValue("65000");
 await retry.click();
 await expect(page.getByText("This order request was already recorded and confirmed.")).toBeVisible();
 expect(f.intents).toHaveLength(2);
 expect(f.intents[0]).toEqual(f.intents[1]);
 expect(f.rows()).toHaveLength(1);
 const row=page.locator("#trade-orders .spot-order-row");
 await row.getByRole("button",{name:"Cancel",exact:true}).click();
 await expect(page.getByText("Cancel result is unconfirmed. Keep the same request ID and refresh order history before retrying.")).toBeVisible();
 await row.getByRole("button",{name:"Retry cancel"}).click();
 await expect(page.getByText("This cancellation was already recorded and confirmed.")).toBeVisible();
 expect(f.cancellations).toHaveLength(2);
 expect(f.cancellations[0]).toEqual(f.cancellations[1]);
 expect(f.unauthorizedMethods).toEqual([]);
});

test("trade interaction QA spot status: explicit rejection is not reported as pending",async({page})=>{
 const f=await setup(page,"rejected","normal");
 await f.form.getByLabel("Quantity · BTC").fill("0.01");
 await f.form.getByRole("button",{name:"Buy BTC",exact:true}).click();
 await expect(page.getByText("Order was not submitted. Check the details and try again.")).toBeVisible();
 await expect(f.form.getByRole("button",{name:"Retry same order"})).toHaveCount(0);
 await expect(f.form.getByLabel("Quantity · BTC")).toBeEnabled();
 expect(f.rows()).toHaveLength(0);
 expect(f.intents).toHaveLength(1);
});

test("trade interaction QA spot status: rejected history never reports cancelled",async({page})=>{
 const f=await setup(page,"normal","history-rejected");
 await f.form.getByLabel("Quantity · BTC").fill("0.01");
 await f.form.getByRole("button",{name:"Buy BTC",exact:true}).click();
 const row=page.locator("#trade-orders .spot-order-row");
 await expect(row).toContainText("open");
 await row.getByRole("button",{name:"Cancel",exact:true}).click();
 await expect(page.getByText("The order is closed, but cancellation was not confirmed. Check order history.")).toBeVisible();
 await expect(page.getByText("Order cancellation confirmed in order history.")).toHaveCount(0);
 expect(f.rows()[0].status).toBe("rejected");
});

test("trade interaction QA spot status: order history reflects partial and completed fills when refreshed",async({page})=>{
 const f=await setup(page,"normal","normal");
 await f.form.getByLabel("Quantity · BTC").fill("0.01");
 await f.form.getByRole("button",{name:"Buy BTC",exact:true}).click();
 await expect(page.getByText("Limit order accepted and confirmed in order history.")).toBeVisible();
 f.updateFirst("partially_filled","0.004");
 await page.goto("/orders");
 await expect(page.getByText(/^(partially_filled|partially filled)$/i).filter({visible:true}).first()).toBeVisible();
 f.updateFirst("filled","0");
 await page.reload();
 await expect(page.getByText(/^filled$/i).filter({visible:true}).first()).toBeVisible();
 expect(f.intents).toHaveLength(1);
 expect(f.cancellations).toHaveLength(0);
});

test("trade interaction QA spot status: explicit cancellation rejection is not pending",async({page})=>{
 const f=await setup(page,"normal","rejected");
 await f.form.getByLabel("Quantity · BTC").fill("0.01");
 await f.form.getByRole("button",{name:"Buy BTC",exact:true}).click();
 const row=page.locator("#trade-orders .spot-order-row");
 await row.getByRole("button",{name:"Cancel",exact:true}).click();
 await expect(page.getByText("Cancellation was rejected. Check the order status.")).toBeVisible();
 await expect(row.getByRole("button",{name:"Retry cancel"})).toHaveCount(0);
 expect(f.cancellations).toHaveLength(1);
 expect(f.rows()[0].status).toBe("open");
});

test("trade interaction QA spot status: a refused retry does not erase the unresolved original",async({page})=>{
 const f=await setup(page,"lost-then-denied","normal");
 await f.form.getByLabel("Quantity · BTC").fill("0.01");
 await f.form.getByRole("button",{name:"Buy BTC",exact:true}).click();
 const retry=f.form.getByRole("button",{name:"Retry same order"});
 await expect(retry).toBeEnabled();
 await retry.click();
 await expect(page.getByText("Order result is unconfirmed. Keep the same request ID and check order history before retrying.")).toBeVisible();
 await expect(retry).toBeEnabled();
 await expect(f.form.getByLabel("Quantity · BTC")).toBeDisabled();
 await retry.click();
 await expect(page.getByText("This order request was already recorded and confirmed.")).toBeVisible();
 expect(f.rows()).toHaveLength(1);
 expect(f.intents).toEqual([f.intents[0],f.intents[0],f.intents[0]]);
});
