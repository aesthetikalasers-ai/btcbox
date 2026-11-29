/* BTCBOX views-missing.js — new account-hub views (me/fiat/cards/transfer/invite/payment).
   Loaded dynamically by views-account.js (index.html unchanged). All data from real interfaces only. */
"use strict";
/* ===== inject CSS (dedupe) ===== */
(function(){
  var CSS_HREF='/assets/css/views-account.css';
  if(!document.querySelector('link[href="'+CSS_HREF+'"]')){
    var l=document.createElement('link');l.rel='stylesheet';l.href=CSS_HREF;document.head.appendChild(l);
  }
})();

/* ===== push Account into sidebar NAV (idempotent) ===== */
if(typeof NAV!=='undefined' && Array.isArray(NAV) && !NAV.some(function(n){return n.route==='me';})){
  NAV.push({route:'me',label:'Account',icon:'<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>'});
}

/* ===== shared helpers ===== */
function vmHeader(title, sub, backHref){
  return '<div class="va-header">'+
    '<a class="va-back" href="'+(backHref||'#/me')+'" aria-label="Back">'+
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>'+
    '</a>'+
    '<div style="flex:1;min-width:0"><h1 class="va-title">'+title+'</h1>'+(sub?'<div class="va-sub">'+sub+'</div>':'')+'</div>'+
  '</div>';
}
function vmSoonIcon(path){
  return '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+path+'</svg>';
}
function vmSoon(title, sub, items, backHref){
  return '<div class="va-page va-page-narrow">'+
    vmHeader(title, sub, backHref||'#/me')+
    '<div class="card va-soon">'+
      '<div class="va-soon-icon">'+vmSoonIcon('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>')+'</div>'+
      '<div class="va-soon-title">Service Unavailable</div>'+
      '<div class="va-soon-sub">This service is currently unavailable. Your funds are safe; please use the available spot trading, deposit, and earn services.</div>'+
      '<div class="va-soon-list">'+items.map(function(it){
        return '<div class="va-soon-item"><span class="va-soon-check"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span><span>'+it+'</span></div>';
      }).join('')+'</div>'+
      '<a href="'+(backHref||'#/me')+'" class="btn btn-primary">Back to Account</a>'+
    '</div>'+
  '</div>';
}

/* ================= #/me 我的 ================= */
VIEWS.me = function(){
  var email=(state.user&&state.user.email)||'Not signed in';
  var uid=(state.user&&state.user.uid)?('UID '+state.user.uid):'UID unavailable';
  var letter=(email[0]||'?').toUpperCase();
  var rawKycStatus=state.kyc&&state.kyc.status;
  var st=rawKycStatus&&typeof rawKycStatus==='object'?String(rawKycStatus.status||'unverified').toLowerCase():String(rawKycStatus||'unverified').toLowerCase();
  var kycLabel=st==='pending'?'Verification Pending':(st==='approved'?'Verified':'Unverified');
  var kycClass=st==='pending'?'va-badge-warn':(st==='approved'?'va-badge-up':'va-badge-muted');
  var twofaLabel=state.settings.twofa?'Enabled':'Not enabled';
  var fundLabel=state.settings.fundPwdSet?'Configured':'Not configured';
  function hubIcon(path){
    return '<span class="va-hub-icon" aria-hidden="true"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+path+'</svg></span>';
  }
  function hubLink(href,title,desc,icon,meta){
    return '<a class="va-hub-action" href="'+href+'">'+hubIcon(icon)+'<span class="va-hub-copy"><span class="va-hub-action-title">'+title+'</span><span class="va-hub-action-desc">'+desc+'</span></span>'+(meta||'')+'<svg class="va-hub-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></a>';
  }
  var personPath='<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>';
  var shieldPath='<path d="M12 2 4 6v6c0 5 3.5 8.5 8 10 4.5-1.5 8-5 8-10V6z"/><path d="m9 12 2 2 4-4"/>';
  var supportPath='<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 10h8M8 14h5"/>';
  var paymentPath='<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>';
  var rewardsPath='<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>';
  return '<div class="va-account-page va-page va-page-narrow va-hub">'+
    vmHeader('My Account','Your identity, security and account access','#/markets')+
    '<section class="va-hub-identity" aria-label="Account identity">'+
      '<div class="va-avatar">'+letter+'</div>'+
      '<div class="va-hub-identity-copy"><div class="va-hub-eyebrow">SIGNED IN AS</div><div class="va-email">'+email+'</div><div class="va-uid">'+uid+'</div>'+
        '<div class="va-profile-badges"><span class="va-badge '+kycClass+'"><span class="va-dot"></span>'+kycLabel+'</span></div>'+
      '</div>'+
      '<button type="button" id="me-profile" class="va-hub-profile-btn" aria-label="View profile details">Profile details <span aria-hidden="true">›</span></button>'+
    '</section>'+
    '<a class="va-hub-assets" href="#/assets" aria-label="Open Assets">'+
      '<span class="va-hub-assets-copy"><span class="va-hub-eyebrow">WALLET & ASSET RECORDS</span><span class="va-hub-assets-value">View your assets</span><span class="va-hub-assets-note">Balances, market valuation and transaction records</span></span>'+
      '<span class="va-hub-assets-cta">View Assets <span aria-hidden="true">›</span></span>'+
    '</a>'+
    '<section class="va-hub-section" aria-labelledby="hub-security-title">'+
      '<div class="va-hub-section-head"><div><h2 id="hub-security-title">Identity & Security</h2><p>Protect access to your account and funds</p></div><span class="va-hub-section-index">01</span></div>'+
      '<div class="va-hub-panel">'+
        hubLink('#/kyc','Identity Verification','Verification status and next steps',personPath,'<span class="va-hub-state">'+kycLabel+'</span>')+
        hubLink('#/settings','Security & Preferences','Passwords, 2FA and display preferences',shieldPath,'<span class="va-hub-state">'+(state.settings.twofa?'2FA on':'2FA off')+'</span>')+
      '</div>'+
      '<div class="va-hub-security-note"><span class="va-hub-security-dot"></span><span>Fund password: <b>'+fundLabel+'</b></span><span class="va-hub-security-sep">·</span><span>Two-factor authentication: <b>'+twofaLabel+'</b></span></div>'+
    '</section>'+
    '<section class="va-hub-section" aria-labelledby="hub-support-title">'+
      '<div class="va-hub-section-head"><div><h2 id="hub-support-title">Help & Support</h2><p>Get assistance with your account and services</p></div><span class="va-hub-section-index">02</span></div>'+
      '<div class="va-hub-panel">'+hubLink('#/support','Customer Support','Contact the BTCBOX support team',supportPath,'')+'</div>'+
    '</section>'+
    '<button type="button" id="me-logout" class="va-hub-logout"><span class="va-hub-logout-icon" aria-hidden="true">↗</span><span><b>Log Out</b><small>Sign out of this BTCBOX account</small></span></button>'+
  '</div>';
};
VIEWS.me.afterRender = function(){
  // Refresh first, then rerender only when the account snapshot changed. The
  // route check prevents a late response from replacing a page the user left.
  function snapshot(){return JSON.stringify({user:state.user,kyc:state.kyc,settings:state.settings,balances:state.balances});}
  var before=snapshot();
  try{
    apiAdapter.account().then(function(r){
      if(r && r.ok && parseHash().route==='me' && snapshot()!==before) router();
    }).catch(function(){});
  }catch(e){}
  var prof=$('#me-profile');
  if(prof) prof.onclick=function(){
    var email=(state.user&&state.user.email)||'—';
    var uid=(state.user&&state.user.uid)?state.user.uid:'—';
    var rawKycStatus=state.kyc&&state.kyc.status;
    var st=rawKycStatus&&typeof rawKycStatus==='object'?String(rawKycStatus.status||'unverified').toLowerCase():String(rawKycStatus||'unverified').toLowerCase();
    BTCBox.modal({
      title:'Profile',
      content:'<div class="va-confirm-row"><span class="va-confirm-k">Email</span><span class="va-confirm-v">'+email+'</span></div>'+
        '<div class="va-confirm-row"><span class="va-confirm-k">UID</span><span class="va-confirm-v">'+uid+'</span></div>'+
        '<div class="va-confirm-row"><span class="va-confirm-k">KYC Status</span><span class="va-confirm-v">'+st.charAt(0).toUpperCase()+st.slice(1)+'</span></div>'+
        '<div class="va-confirm-row"><span class="va-confirm-k">2FA</span><span class="va-confirm-v">'+(state.settings.twofa?'Enabled':'Disabled')+'</span></div>'+
        '<div class="va-confirm-row"><span class="va-confirm-k">Fund Password</span><span class="va-confirm-v">'+(state.settings.fundPwdSet?'Set':'Not set')+'</span></div>',
      buttons:[{text:'Close',variant:'primary',onClick:function(c){c();}}]
    });
  };
  if(prof) prof.onkeydown=function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();prof.click();}};
  var lo=$('#me-logout'); if(lo) lo.onclick=function(){ if(window.confirmLogout) window.confirmLogout(); };
};

/* ================= #/fiat legacy route ================= */
// Fiat deposits and general fiat payment services are not offered here.
// Bank withdrawals are available from the dedicated withdrawal page.
VIEWS.fiat = function(){
  return '<div class="va-page va-page-narrow">'+
    vmHeader('Fiat Services','Bank withdrawals are managed separately','#/me')+
    '<div class="card va-soon"><div class="va-soon-title">Fiat deposits are unavailable</div>'+
    '<div class="va-soon-sub">Use the Withdraw page for supported bank payouts. This page does not accept deposits or link payment cards.</div>'+
    '<a href="#/withdraw" class="btn btn-primary">Go to Withdraw</a></div></div>';
};

/* ================= #/cards legacy route ================= */
// The old disabled bank-card preview has been retired. Route legacy links to
// the account hub instead of displaying obsolete or misleading availability copy.
VIEWS.cards = VIEWS.me;
VIEWS.cards.afterRender = VIEWS.me.afterRender;

/* ================= #/transfer legacy route ================= */
// Do not show a transfer form until an executable transfer API is connected.
VIEWS.transfer = function(){
  return '<div class="va-page va-page-narrow">'+
    vmHeader('Transfer','Internal account transfers','#/me')+
    '<div class="card va-soon"><div class="va-soon-title">Internal transfers are unavailable</div>'+
    '<div class="va-soon-sub">No transfer will be submitted from this page. Your account balances are not changed here.</div>'+
    '<a href="#/me" class="btn btn-primary">Back to Account</a></div></div>';
};

/* ================= #/invite and #/payment legacy routes ================= */
// These unfinished destinations are intentionally retired instead of showing preview functionality.
VIEWS.invite = VIEWS.me;
VIEWS.invite.afterRender = VIEWS.me.afterRender;
VIEWS.payment = VIEWS.me;
VIEWS.payment.afterRender = VIEWS.me.afterRender;
