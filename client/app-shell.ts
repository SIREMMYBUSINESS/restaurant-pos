import { CapacitorNativeSecureStorageBridge } from './native-secure-storage';
import { mountLocalHubAdministration } from './local-hub-admin';
import { DevicePairingClient, NativeDeviceCredentialStore, mountDevicePairingScreen, type PairedDevice } from './device-pairing';
import { loginPosStaff, type PosStaffSession } from './pos-session';
import { IndexedDbOrderOutbox } from './offline/order-outbox';
import { FetchLocalKitchenTransport, IndexedDbLocalKitchenStore, LocalKitchenCoordinator } from './offline/local-kitchen';
import { PosOrderKitchenHost, createCloudKdsStatusReconciler, createCloudKdsTicketResolver } from './offline/pos-order-kitchen-host';
import type { KitchenStatus, LocalKitchenOrder } from '../src/local-kitchen-hub';
import { WaiterOrderCart, authorizeOrderCorrection, type CorrectionAuthorizer, type ModifierGroup } from './order-entry';
import { IndexedDbAmendmentOutbox, type AmendmentScope } from './offline/amendment-outbox';
import { sendClaimedAmendment } from './offline/amendment-sync';
import { IndexedDbProposalOutbox, type AmendmentProposalDraft, type ProposalScope, type ProposalRecord } from './offline/proposal-outbox';
import { ProposalReconnectSync, flushPendingProposals, isTerminalProposalHttpStatus } from './offline/proposal-sync';
import { isValidStaffPin, hasMatchingApprovalRevision } from './manager-approval-guards';
import { presentKdsCorrection } from './kds-correction-presentation';
import { filterMenuItems, type MenuCategory } from './menu-filter';

const css = `
:root{color-scheme:light;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#172033;background:#f3f6fb;font-synthesis:none;text-rendering:optimizeLegibility;--ink:#172033;--muted:#64748b;--line:#dbe3ee;--surface:#fff;--brand:#147d72;--brand-dark:#10675f;--warning:#fff7e6;--warning-line:#e7b34c;--danger:#a52828}
*{box-sizing:border-box}html{min-width:320px;background:#f3f6fb}body{margin:0;min-width:320px;min-height:100vh;background:linear-gradient(180deg,#edf4f7 0,#f6f8fb 260px,#f3f6fb 100%)}button,input,select,textarea{font:inherit}button{touch-action:manipulation}
#pos-root{min-height:100vh;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)}.pos{width:min(100%,1440px);margin:0 auto;padding:clamp(16px,3vw,36px)}
.pos>h1{margin:0 0 22px;padding:18px 22px;border-radius:18px;background:linear-gradient(115deg,#123b53,#147d72);color:#fff;font-size:clamp(1.35rem,3vw,1.85rem);letter-spacing:-.035em;box-shadow:0 12px 30px #123b531c}
.pos form,.pos section{display:grid;gap:14px;min-width:0}.pos h2{margin:4px 0 2px;font-size:clamp(1.12rem,2.2vw,1.4rem);letter-spacing:-.025em;color:var(--ink)}.pos h3{margin:0 0 8px;font-size:1.02rem;color:var(--ink)}.pos p{line-height:1.5}
.pos label{display:grid;gap:7px;font-size:.9rem;font-weight:650;color:#334155}.pos input,.pos select,.pos textarea{width:100%;min-width:0;min-height:46px;padding:11px 13px;border:1px solid #cbd5e1;border-radius:11px;background:#fff;color:var(--ink);outline:none;transition:border-color .15s,box-shadow .15s}.pos textarea{min-height:84px;resize:vertical}
.pos input:focus-visible,.pos select:focus-visible,.pos textarea:focus-visible{border-color:var(--brand);box-shadow:0 0 0 3px #147d7226}
.pos button{min-height:46px;padding:11px 16px;border:1px solid var(--brand);border-radius:11px;background:var(--brand);color:#fff;font-weight:700;cursor:pointer;transition:background .15s,border-color .15s,transform .15s,box-shadow .15s}.pos button:hover:not(:disabled){background:var(--brand-dark);border-color:var(--brand-dark);box-shadow:0 5px 14px #147d7226}.pos button:active:not(:disabled){transform:translateY(1px)}.pos button:focus-visible{outline:3px solid #147d7255;outline-offset:2px}.pos button:disabled{opacity:.48;cursor:not-allowed;box-shadow:none}
.pos-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr));gap:12px;align-items:stretch}.pos-card{min-width:0;padding:16px;border:1px solid var(--line);border-radius:16px;background:var(--surface);box-shadow:0 3px 12px #1e293b08}.pos-card p{margin:7px 0}
.pos button.pos-card,.pos button.pos-menu-item{display:flex;flex-direction:column;align-items:flex-start;justify-content:center;gap:6px;min-height:94px;padding:16px;text-align:left;background:#fff;color:var(--ink);border-color:var(--line);white-space:normal}.pos button.pos-card:hover:not(:disabled),.pos button.pos-menu-item:hover:not(:disabled){background:#f1f8f7;border-color:#91c6bd;color:#123b53}.pos-menu-item strong{font-size:1rem}.pos-menu-item small{color:var(--muted);font-weight:600}
.pos-menu-browser{display:grid;gap:12px;min-width:0;align-content:start}.pos-menu-search-label{display:grid;gap:6px}.pos-menu-category-nav{display:flex;gap:8px;overflow-x:auto;padding:2px 0 6px;overscroll-behavior-x:contain}.pos button.pos-category-button{flex:0 0 auto;min-height:42px;padding:9px 14px;background:#fff;color:var(--ink);border-color:var(--line);white-space:nowrap}.pos button.pos-category-button[aria-pressed="true"]{background:var(--brand);color:#fff;border-color:var(--brand)}.pos-menu-empty{grid-column:1/-1;margin:0;color:var(--muted)}
.pos-status{margin:0;padding:12px 14px;border:1px solid #d7e1eb;border-radius:12px;background:#f1f5f9;color:#334155;font-size:.92rem;line-height:1.5;overflow-wrap:anywhere}.pos-pending{background:var(--warning);border:1px solid var(--warning-line);color:#754b00}
.pos-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.pos-topbar{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 16px;border:1px solid var(--line);border-radius:14px;background:#fff}.pos-topbar p{margin:0;font-weight:700;color:#334155}.pos-workspace{gap:18px!important}
.pos-order-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;align-items:start}.pos-order-fields label{min-width:0}.pos-menu-grid{grid-template-columns:repeat(auto-fill,minmax(min(100%,190px),1fr))}
.pos-cart{gap:12px!important}.pos-cart-line{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px;padding:11px 0;border-bottom:1px solid #edf1f5}.pos-cart-line:last-of-type{border-bottom:0}.pos-cart-name{font-weight:650;overflow-wrap:anywhere}.pos-cart-controls{display:flex;align-items:center;gap:6px}.pos-cart-controls button{min-width:42px;min-height:42px;padding:7px 11px}.pos-cart-controls .pos-remove{background:#fff;color:var(--danger);border-color:#efcaca}
.pos-kds-grid{grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));align-items:start}.pos-kds-ticket{border-top:4px solid var(--brand)}.pos-kds-ticket>h3{font-size:1.1rem}.pos-correction{white-space:pre-wrap;border-left:4px solid #d99a28;background:#fff8e9}.pos-empty{color:var(--muted);font-style:italic}
.pos [hidden]{display:none!important}.pos-workspace-nav{display:flex;gap:8px;flex-wrap:wrap;padding:6px;border:1px solid var(--line);border-radius:14px;background:var(--surface)}.pos-workspace-nav button{background:transparent;color:var(--ink);border-color:transparent}.pos-workspace-nav button[aria-selected="true"]{background:var(--brand);color:#fff}.pos-order-layout{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(300px,.85fr);align-items:start;gap:18px}.pos-order-layout .pos-menu-grid{align-content:start}.pos-order-layout .pos-cart{position:sticky;top:12px;max-height:calc(100vh - 24px);overflow:auto}
@media(max-width:900px){.pos-order-layout{grid-template-columns:minmax(0,1fr) minmax(280px,.9fr)}}
@media(max-width:760px){.pos-order-layout{grid-template-columns:1fr}.pos-order-layout .pos-cart{position:static;max-height:none;overflow:visible}.pos{padding:14px}.pos>h1{margin-bottom:16px;padding:16px;border-radius:14px}.pos-order-fields{grid-template-columns:1fr}.pos-grid,.pos-menu-grid,.pos-kds-grid{grid-template-columns:1fr}.pos-card{padding:14px}.pos-topbar{align-items:flex-start}.pos-topbar button{width:100%}.pos-cart-line{grid-template-columns:minmax(0,1fr) auto}.pos-cart-controls button{min-width:44px;min-height:44px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{scroll-behavior:auto!important;transition:none!important}}
`;

type MenuItem = {id:string;category_id:string;sku?:string|null;name:string;price_minor:number;preparation_station:string;description?:string|null};
type SavedOrder = {id:string;order_number:string;order_type:'dine_in'|'takeaway'|'delivery';dining_table_id:string|null;notes:string|null;status:string;revision_number:number;total_minor:number;currency:string;created_at:string;lines:Array<{id:string;item_id:string;item_name_snapshot:string;quantity:number;unit_price_minor:number;line_total_minor:number;notes:string|null;modifiers:string[]}>};
const formatMoney=(minor:number,currency='GMD')=>new Intl.NumberFormat('en-GM',{style:'currency',currency,minimumFractionDigits:2,maximumFractionDigits:2}).format(minor/100);

type Session = PosStaffSession;
type Host = PosOrderKitchenHost;

export function mountPosApplication(root: HTMLElement): () => void {
  const doc=root.ownerDocument;
  const style=doc.createElement('style'); style.textContent=css;
  const app=doc.createElement('main'); app.className='pos';
  const heading=doc.createElement('h1'); heading.textContent='Restaurant POS'; heading.className='pos-brand';
  const content=doc.createElement('section'); app.append(heading,content); root.replaceChildren(style,app);
  let disposed=false, pairing:DevicePairingClient|undefined, paired:PairedDevice|undefined;
  let hubAdminCleanup:(()=>void)|undefined;
  let hubUrl='', apiBaseUrl='', businessSlug='', session:Session|undefined, host:Host|undefined;
  let menu:MenuItem[]=[], menuCategories:MenuCategory[]=[], modifierGroups:ModifierGroup[]=[], amendmentOutbox:IndexedDbAmendmentOutbox|undefined, proposalOutbox:IndexedDbProposalOutbox|undefined, proposalReconnectSync:ProposalReconnectSync|undefined;
  let currentSavedOrders:SavedOrder[]=[];
  let kitchenRefreshTimer:number|undefined,kitchenResumeHandler:(()=>void)|undefined;
  const stopKitchenRefresh=()=>{
    if(kitchenRefreshTimer!==undefined){doc.defaultView?.clearInterval(kitchenRefreshTimer);kitchenRefreshTimer=undefined;}
    if(kitchenResumeHandler){doc.defaultView?.removeEventListener('online',kitchenResumeHandler);doc.defaultView?.removeEventListener('pageshow',kitchenResumeHandler);doc.removeEventListener('visibilitychange',kitchenResumeHandler);kitchenResumeHandler=undefined;}
  };
  let draftOrderType:SavedOrder['order_type']='takeaway',draftTable='',draftNotes='';
  let orderNotice:{message:string;pending:boolean}|undefined;
  let cart=new WaiterOrderCart();
  const cleanup=()=>{disposed=true;hubAdminCleanup?.();hubAdminCleanup=undefined;stopKitchenRefresh();proposalReconnectSync?.stop();proposalReconnectSync=undefined;host?.stop();amendmentOutbox?.close();amendmentOutbox=undefined;proposalOutbox?.close();proposalOutbox=undefined;root.replaceChildren();};
  const status=(parent:HTMLElement,message:string, pending=false)=>{
    const node=doc.createElement('p');node.className=pending?'pos-status pos-pending':'pos-status';
    node.setAttribute('role','status');node.setAttribute('aria-live','polite');node.textContent=message;parent.append(node);return node;
  };
  const input=(form:HTMLElement,labelText:string,name:string,type='text')=>{
    const label=doc.createElement('label');label.textContent=labelText;
    const control=doc.createElement('input');control.name=name;control.type=type;control.required=true;label.append(control);form.append(label);return control;
  };
  const renderPairing=()=>{
    if(!CapacitorNativeSecureStorageBridge.isAvailable()){
      content.replaceChildren();status(content,'Pairing and hub administration require the installed Android or iOS app with native secure storage. Browser storage is not used for bearer credentials.');return;
    }
    const form=doc.createElement('form');form.append(Object.assign(doc.createElement('h2'),{textContent:'Pair this POS device'}));
    const admin=doc.createElement('button');admin.type='button';admin.textContent='Hub Administration';
    admin.addEventListener('click',()=>{hubAdminCleanup?.();hubAdminCleanup=mountLocalHubAdministration(content,()=>{hubAdminCleanup?.();hubAdminCleanup=undefined;renderPairing();});});
    form.append(admin);
    const address=input(form,'Restaurant hub HTTPS address','hub','url');address.placeholder='https://[hub LAN address]:4318';
    const pair=doc.createElement('button');pair.textContent='Continue to secure pairing';form.append(pair);
    const message=status(form,'Use the owner-issued one-time pairing code.');
    form.addEventListener('submit',event=>{
      event.preventDefault();
      try{
        const url=new URL(address.value.trim());
        if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw new Error('Use an HTTPS hub URL without credentials, query or fragment.');
        hubUrl=url.toString();
        pairing=new DevicePairingClient({hubUrl,credentials:new NativeDeviceCredentialStore(new CapacitorNativeSecureStorageBridge())});
        const panel=doc.createElement('div');content.replaceChildren(panel);
        mountDevicePairingScreen(panel,{client:pairing,onPaired:async device=>{
          paired=device;
          const credential=await pairing!.credential(device.deviceId);
          if(!credential?.cloudApiBaseUrl||!credential.businessSlug){
            status(content,'Pairing succeeded, but the local hub has no verified cloud POS configuration. Ask the hub administrator to configure POS_API_BASE_URL and POS_BUSINESS_SLUG, then pair again.');
            paired=undefined;
            return;
          }
          apiBaseUrl=credential.cloudApiBaseUrl;
          businessSlug=credential.businessSlug;
          renderLogin();
        }});
      }catch(error){message.textContent=error instanceof Error?error.message:'Invalid hub address.';}
    });
    content.replaceChildren(form);
  };
  const renderLogin=()=>{
    if(!paired||!pairing)return;
    const form=doc.createElement('form');form.append(Object.assign(doc.createElement('h2'),{textContent:'Staff sign in'}));
    const connection=doc.createElement('p');connection.className='pos-status';
    connection.textContent='Connected to '+businessSlug+' · outlet '+paired.outletId+' · '+apiBaseUrl;
    form.append(connection);
    const staff=input(form,'Staff ID','staff');
    const outlet=input(form,'Outlet ID','outlet');outlet.value=paired.outletId;
    const pin=input(form,'Staff PIN (6–12 digits)','pin','password');pin.inputMode='numeric';pin.minLength=6;pin.maxLength=12;
    const label=input(form,'Device label','device');label.value=paired.deviceLabel;
    const submit=doc.createElement('button');submit.textContent='Sign in and open orders';form.append(submit);
    const message=status(form,'Session scope must match the paired hub business and outlet.');
    form.addEventListener('submit',async event=>{
      event.preventDefault();submit.disabled=true;
      try{
        const loggedIn=await loginPosStaff({apiBaseUrl,businessSlug,staffUserId:staff.value,outletId:outlet.value,pin:pin.value,deviceLabel:label.value});
        pin.value='';
        if(loggedIn.businessId!==paired!.businessId||loggedIn.outletId!==paired!.outletId||loggedIn.role!==paired!.role)
          throw new Error('Staff session and paired hub device must match business, outlet and role.');
        session=loggedIn;await openWorkspace();
      }catch(error){message.textContent=error instanceof Error?error.message:'Staff sign-in failed.';}
      finally{submit.disabled=false;}
    });
    content.replaceChildren(form);
  };
  const openWorkspace=async()=>{
    if(!session||!paired||!pairing)throw new Error('paired device and authenticated staff session required');
    const getHubToken=async()=> (await pairing!.credential(paired!.deviceId))?.token??null;
    const localKitchen=new LocalKitchenCoordinator(
      {businessId:session.businessId,outletId:session.outletId},paired.deviceId,
      new IndexedDbLocalKitchenStore(),new FetchLocalKitchenTransport(hubUrl,getHubToken),
    );
    const getAccessToken=()=>session?.token??null;
    host=new PosOrderKitchenHost({
      outbox:new IndexedDbOrderOutbox(),
      scope:{businessId:session.businessId,outletId:session.outletId,deviceId:session.deviceId},
      apiBaseUrl,getAccessToken,localKitchen,
      resolveCloudTicketIds:createCloudKdsTicketResolver({apiBaseUrl,getAccessToken}),
      cloudStatus:createCloudKdsStatusReconciler({apiBaseUrl,getAccessToken}),
      onLifecycleError:error=>console.error('Kitchen/cloud reconciliation remains queued',error),
    });
    await host.start();
    amendmentOutbox=new IndexedDbAmendmentOutbox();await amendmentOutbox.open();
    proposalOutbox=new IndexedDbProposalOutbox();await proposalOutbox.open();
    const response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/catalog',{headers:{authorization:'Bearer '+session.token},cache:'no-store'});
    if(!response.ok)throw new Error('Catalog request failed ('+response.status+').');
    const data=await response.json() as {categories?:MenuCategory[];items?:MenuItem[];modifier_groups?:ModifierGroup[]};
    menuCategories=Array.isArray(data.categories)?data.categories:[];
    menu=Array.isArray(data.items)?data.items:[];modifierGroups=Array.isArray(data.modifier_groups)?data.modifier_groups:[];
    renderOrders();
  };
  const renderOrders=()=>{
    if(!session||!host)return;
    const panel=doc.createElement('section');panel.className='pos-workspace';
    const top=doc.createElement('div');top.className='pos-topbar';
    const who=doc.createElement('p');who.textContent=session.displayName+' · '+session.role;
    const logout=doc.createElement('button');logout.textContent='End session';
    logout.addEventListener('click',async()=>{
      const token=session?.token;stopKitchenRefresh();proposalReconnectSync?.stop();proposalReconnectSync=undefined;host?.stop();host=undefined;amendmentOutbox?.close();amendmentOutbox=undefined;proposalOutbox?.close();proposalOutbox=undefined;
      try{await fetch(apiBaseUrl.replace(/\/+$/,'')+'/auth/logout',{method:'POST',headers:{authorization:'Bearer '+token}});}catch{}
      session=undefined;cart=new WaiterOrderCart();renderLogin();
    });
    top.append(who,logout);panel.append(top);
    const state=status(panel,session.role==='kitchen'
      ?'Local kitchen tickets and server-accepted cloud orders are shown below.'
      :orderNotice?.message??'Drafts are stored locally and kitchen delivery is attempted over the restaurant LAN.',orderNotice?.pending??false);
    if(session.role==='kitchen'){
      const list=doc.createElement('div');list.className='pos-grid pos-kds-grid';
      let refreshing=false;
      const refresh=async()=>{
        if(refreshing||disposed)return;
        refreshing=true;
        const nextList=doc.createElement('div');nextList.className=list.className;
        try{
          let localTickets:Awaited<ReturnType<FetchLocalKitchenTransport['list']>>=[];
          let localNotice='';
          let cloudTickets:Array<{
            id:string;station:string;status:string;order:{number:string;type:string;table_name:string|null;
              corrections?:Array<Record<string,unknown>>};
            lines:Array<{item_name:string;quantity:number;notes:string|null;modifiers:Array<{name:string;price_delta_minor:number}>}>;
            corrections?:Array<Record<string,unknown>>;
          }>=[];
          let cloudNotice='';
          const credential=await pairing!.credential(paired!.deviceId).catch(error=>{localNotice=error instanceof Error?error.message:'Unable to read local hub credential.';return null;});
          if(credential?.token){
            try{
              const transport=new FetchLocalKitchenTransport(hubUrl,()=>credential.token);
              localTickets=await transport.list();
              for(const ticket of localTickets){
                const card=doc.createElement('article');card.className='pos-card pos-kds-ticket';
                const title=doc.createElement('h3');title.textContent=ticket.order.orderType.replace('_',' ')+' · '+ticket.status.toUpperCase();card.append(title);
                for(const line of ticket.order.lines){const p=doc.createElement('p');p.textContent=line.quantity+' × '+line.name;card.append(p);}
                const next:KitchenStatus|null=ticket.status==='queued'?'preparing':ticket.status==='preparing'?'ready':ticket.status==='ready'?'served':null;
                if(next){
                  const action=doc.createElement('button');action.textContent=next==='preparing'?'Start preparing':next==='ready'?'Mark ready':'Mark served';
                  action.addEventListener('click',async()=>{
                    action.disabled=true;
                    try{
                      const event={eventId:crypto.randomUUID(),localTicketId:ticket.localTicketId,expectedVersion:ticket.version,status:next,deviceId:paired!.deviceId,createdAt:Date.now()};
                      await transport.transition(event);await refresh();
                    }catch(error){state.textContent=error instanceof Error?error.message:'Kitchen status update failed.';}
                    finally{action.disabled=false;}
                  });card.append(action);
                }
                nextList.append(card);
              }
              if(!localTickets.length)status(nextList,'No local kitchen tickets yet.');
            }catch(error){localNotice=error instanceof Error?error.message:'Unable to load local kitchen tickets.';}
          }else if(!localNotice){localNotice='Local hub credential expired. Pair this device again.';}

          try{
            const cloudResponse=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/kds/tickets?status=queued,preparing,ready',{
              headers:{authorization:'Bearer '+session!.token},cache:'no-store'
            });
            if(!cloudResponse.ok)throw new Error('Cloud KDS request failed ('+cloudResponse.status+').');
            const cloudData=await cloudResponse.json() as {tickets?:Array<{
              id:string;station:string;status:string;order:{number:string;type:string;table_name:string|null;
                corrections?:Array<Record<string,unknown>>};
              lines:Array<{item_name:string;quantity:number;notes:string|null;modifiers:Array<{name:string;price_delta_minor:number}>}>;
              corrections?:Array<Record<string,unknown>>;
            }>};
            cloudTickets=Array.isArray(cloudData.tickets)?cloudData.tickets:[];
            const heading=doc.createElement('h3');heading.textContent='Accepted cloud orders';nextList.append(heading);
            const correctionText=(event:Record<string,unknown>)=>{
              const presentation=presentKdsCorrection(event);
              return presentation.label+' · '+presentation.change+'\n'+presentation.attribution+
                (presentation.timestamp?' · '+presentation.timestamp:'');
            };
            for(const ticket of cloudTickets){
              const card=doc.createElement('article');card.className='pos-card pos-kds-ticket';
              const title=doc.createElement('h3');
              title.textContent=ticket.order.number+' · '+ticket.station.toUpperCase()+' · '+ticket.status.toUpperCase();
              card.append(title);
              const orderInfo=doc.createElement('p');
              orderInfo.textContent=ticket.order.type.replace('_',' ')+(ticket.order.table_name?' · Table '+ticket.order.table_name:'');
              card.append(orderInfo);
              for(const line of ticket.lines){
                const p=doc.createElement('p');
                p.textContent=line.quantity+' × '+line.item_name+(line.notes?' — '+line.notes:'')+
                  (line.modifiers.length?' · '+line.modifiers.map(m=>m.name).join(', '):'');
                card.append(p);
              }
              const corrections=[...(ticket.order.corrections??[]),...(ticket.corrections??[])];
              if(corrections.length){
                const section=doc.createElement('section');section.setAttribute('aria-label','Kitchen corrections');section.setAttribute('aria-live','polite');
                const heading=doc.createElement('strong');heading.textContent='Corrections';section.append(heading);
                for(const event of corrections){
                  const entry=doc.createElement('p');entry.className='pos-status pos-correction';
                  entry.textContent=correctionText(event);section.append(entry);
                }
                card.append(section);
              }
              nextList.append(card);
            }
            if(!cloudTickets.length)status(nextList,'No accepted cloud kitchen tickets.');
          }catch(error){cloudNotice=error instanceof Error?error.message:'Unable to load accepted cloud KDS tickets.';}

          // Local tickets are committed regardless of cloud availability. Cloud
          // failure is a separate banner and never suppresses offline kitchen work.
          if(localNotice)status(nextList,'Local kitchen: '+localNotice,true);
          if(cloudNotice)status(nextList,'Cloud kitchen unavailable: '+cloudNotice+' Local tickets remain available.',true);
          if(!disposed)list.replaceChildren(...Array.from(nextList.childNodes));
          state.textContent=cloudNotice||localNotice?'Kitchen is operating with a connection warning.':'Kitchen tickets refreshed.';
          state.className=cloudNotice||localNotice?'pos-status pos-pending':'pos-status';
        }catch(error){
          state.textContent=error instanceof Error?error.message:'Kitchen refresh failed.';
          state.className='pos-status pos-pending';
        }finally{refreshing=false;}
      };
      const button=doc.createElement('button');button.textContent='Refresh kitchen tickets';button.addEventListener('click',()=>void refresh());
      panel.append(Object.assign(doc.createElement('h2'),{textContent:'Kitchen display'}),button);
      status(panel,'Tickets refresh every 15 seconds while this screen is visible and when the app reconnects or resumes.');
      panel.append(list);content.replaceChildren(panel);
      kitchenResumeHandler=()=>{if(doc.visibilityState==='visible')void refresh();};
      doc.defaultView?.addEventListener('online',kitchenResumeHandler);
      doc.defaultView?.addEventListener('pageshow',kitchenResumeHandler);
      doc.addEventListener('visibilitychange',kitchenResumeHandler);
      kitchenRefreshTimer=doc.defaultView?.setInterval(()=>{if(doc.visibilityState==='visible')void refresh();},15000);
      void refresh();return;
    }
    if(!['waiter','owner','manager','cashier'].includes(session.role)){
      status(panel,'This staff role cannot create orders.');content.replaceChildren(panel);return;
    }
    panel.append(Object.assign(doc.createElement('h2'),{textContent:'Create order'}));
    const orderPane=doc.createElement('section');orderPane.className='pos-order-pane';
    const correctionsPane=doc.createElement('section');correctionsPane.className='pos-corrections-pane';correctionsPane.hidden=true;
    const workspaceNav=doc.createElement('nav');workspaceNav.className='pos-workspace-nav';workspaceNav.setAttribute('aria-label','Waiter workspace');workspaceNav.setAttribute('role','tablist');
    const orderTab=doc.createElement('button');orderTab.type='button';orderTab.textContent='New order';orderTab.setAttribute('role','tab');orderTab.setAttribute('aria-selected','true');orderTab.setAttribute('aria-controls','pos-order-pane');
    const correctionsTab=doc.createElement('button');correctionsTab.type='button';correctionsTab.textContent='Saved orders & approvals';correctionsTab.setAttribute('role','tab');correctionsTab.setAttribute('aria-selected','false');correctionsTab.setAttribute('aria-controls','pos-corrections-pane');
    orderPane.id='pos-order-pane';orderPane.setAttribute('role','tabpanel');orderPane.setAttribute('aria-labelledby','pos-order-tab');orderTab.id='pos-order-tab';
    correctionsPane.id='pos-corrections-pane';correctionsPane.setAttribute('role','tabpanel');correctionsPane.setAttribute('aria-labelledby','pos-corrections-tab');correctionsTab.id='pos-corrections-tab';
    const activateWorkspaceTab=(tab:'orders'|'corrections')=>{const showOrders=tab==='orders';orderPane.hidden=!showOrders;correctionsPane.hidden=showOrders;orderTab.setAttribute('aria-selected',String(showOrders));correctionsTab.setAttribute('aria-selected',String(!showOrders));};
    orderTab.addEventListener('click',()=>activateWorkspaceTab('orders'));correctionsTab.addEventListener('click',()=>activateWorkspaceTab('corrections'));
    workspaceNav.append(orderTab,correctionsTab);panel.append(workspaceNav,orderPane);
    const orderType=doc.createElement('select');
    for(const value of ['takeaway','dine_in','delivery']){const option=doc.createElement('option');option.value=value;option.textContent=value.replace('_',' ');orderType.append(option);}
    orderType.value=draftOrderType;
    const table=doc.createElement('input');table.placeholder='Dining table ID';table.setAttribute('aria-label','Dining table ID');table.value=draftTable;
    const notes=doc.createElement('textarea');notes.placeholder='Order notes';notes.setAttribute('aria-label','Order notes');notes.value=draftNotes;
    orderType.addEventListener('change',()=>{draftOrderType=orderType.value as SavedOrder['order_type'];});
    table.addEventListener('input',()=>{draftTable=table.value;});
    notes.addEventListener('input',()=>{draftNotes=notes.value;});
    const fields=doc.createElement('div');fields.className='pos-order-fields';
    for(const [labelText,control] of [['Order type',orderType],['Table',table],['Order notes',notes]] as const){const label=doc.createElement('label');label.textContent=labelText;label.append(control);fields.append(label);}
    orderPane.append(fields);
    const menuPanel=doc.createElement('section');menuPanel.className='pos-menu-browser';
    const searchLabel=doc.createElement('label');searchLabel.className='pos-menu-search-label';searchLabel.textContent='Search menu';
    const menuSearch=doc.createElement('input');menuSearch.type='search';menuSearch.placeholder='Search item name, description or SKU';menuSearch.setAttribute('aria-label','Search menu items');searchLabel.append(menuSearch);
    const categoryNav=doc.createElement('div');categoryNav.className='pos-menu-category-nav';categoryNav.setAttribute('role','group');categoryNav.setAttribute('aria-label','Filter menu by category');
    const menuItemsGrid=doc.createElement('div');menuItemsGrid.className='pos-grid pos-menu-grid';
    const cartPanel=doc.createElement('section');cartPanel.className='pos-card pos-cart';
    const modifierPicker=doc.createElement('section');modifierPicker.className='pos-card';modifierPicker.hidden=true;
    menuPanel.append(searchLabel,categoryNav,modifierPicker,menuItemsGrid);
    let activeCategoryId:string|null=null;
    let pendingModifierItem:MenuItem|undefined;
    let pendingModifierIds=new Set<string>();
    const renderCartView=()=>{
      cartPanel.replaceChildren(Object.assign(doc.createElement('h3'),{textContent:'Order items'}));
      const snapshot=cart.snapshot();
      if(!snapshot.lines.length)status(cartPanel,'Your order is empty. Add items from the menu to get started.');
      for(const line of snapshot.lines){
        const row=doc.createElement('div');row.className='pos-cart-line';
        const details=doc.createElement('div');
        const name=doc.createElement('div');name.className='pos-cart-name';name.textContent=line.item_name+' · '+formatMoney(line.unit_price_minor+line.modifiers.reduce((sum,option)=>sum+option.price_delta_minor,0));
        details.append(name);
        if(line.modifiers.length){const selected=doc.createElement('small');selected.textContent=line.modifiers.map(option=>option.name).join(', ');details.append(selected);}
        if(line.notes){const note=doc.createElement('small');note.textContent='Note: '+line.notes;details.append(note);}
        const controls=doc.createElement('div');controls.className='pos-cart-controls';
        const minus=doc.createElement('button');minus.type='button';minus.textContent='−';minus.setAttribute('aria-label','Decrease '+line.item_name+' quantity');
        minus.addEventListener('click',()=>{cart.setQuantity(line.line_id,line.quantity-1);orderNotice=undefined;state.textContent='Drafts are stored locally and kitchen delivery is attempted over the restaurant LAN.';state.className='pos-status';renderCartView();});
        const count=doc.createElement('span');count.textContent=String(line.quantity);count.setAttribute('aria-label','Quantity '+line.quantity);
        const plus=doc.createElement('button');plus.type='button';plus.textContent='+';plus.setAttribute('aria-label','Increase '+line.item_name+' quantity');
        plus.addEventListener('click',()=>{if(line.quantity>=999){orderNotice={message:'Maximum quantity for '+line.item_name+' is 999.',pending:false};state.textContent=orderNotice.message;}else{cart.setQuantity(line.line_id,line.quantity+1);orderNotice=undefined;state.textContent='Drafts are stored locally and kitchen delivery is attempted over the restaurant LAN.';}renderCartView();});
        const remove=doc.createElement('button');remove.type='button';remove.className='pos-remove';remove.textContent='Remove';
        remove.addEventListener('click',()=>{cart.removeLine(line.line_id);orderNotice=undefined;state.textContent='Drafts are stored locally and kitchen delivery is attempted over the restaurant LAN.';state.className='pos-status';renderCartView();});
        controls.append(minus,count,plus,remove);row.append(details,controls);cartPanel.append(row);
      }
      const subtotalMinor=cart.totals().subtotal_minor;
      const totals=doc.createElement('section');totals.className='pos-status';totals.setAttribute('aria-label','Order subtotal');
      const subtotal=doc.createElement('strong');subtotal.textContent='Subtotal · '+formatMoney(subtotalMinor);
      const taxNote=doc.createElement('p');taxNote.textContent='VAT/tax and the final total are confirmed by the server after cloud acceptance. A PENDING SYNC draft is not a sale and cannot be charged.';
      totals.append(subtotal,taxNote);cartPanel.append(totals);
      const save=doc.createElement('button');save.textContent='Save draft and send to kitchen';save.disabled=snapshot.lines.length===0;
      save.addEventListener('click',async()=>{
        save.disabled=true;
        try{
          if(orderType.value==='dine_in'&&!table.value.trim())throw new Error('Dining table ID is required for dine-in.');
          const lines=snapshot.lines.map(line=>({line,item:menu.find(row=>row.id===line.item_id)!}));
          const localOrder:LocalKitchenOrder={
            orderType:orderType.value as LocalKitchenOrder['orderType'],
            tableName:orderType.value==='dine_in'?table.value.trim():null,
            notes:notes.value||null,
            lines:lines.map(({line,item})=>({itemId:line.item_id,name:line.item_name,quantity:line.quantity,
              modifiers:line.modifiers.map(option=>option.name),notes:line.notes,station:item.preparation_station})),
          };
          const result=await host!.saveDraft({
            order_type:localOrder.orderType,
            ...(localOrder.tableName?{dining_table_id:localOrder.tableName}:{}),
            ...(notes.value?{notes:notes.value}:{}),
            lines:lines.map(({line})=>({item_id:line.item_id,quantity:line.quantity,
              modifiers:line.modifiers.map(option=>option.id),notes:line.notes})),
            local_kitchen_order:localOrder,
          });
          if(result.state==='succeeded')orderNotice={message:'Cloud accepted. Order is now a sale; no payment has been recorded.',pending:false};
          else orderNotice={message:'PENDING SYNC — saved locally and sent to the kitchen hub. This is not a sale and cannot be charged.',pending:true};
          state.textContent=orderNotice.message;state.className=orderNotice.pending?'pos-status pos-pending':'pos-status';
          cart=new WaiterOrderCart();draftOrderType='takeaway';draftTable='';draftNotes='';
          orderType.value=draftOrderType;table.value='';notes.value='';
          modifierPicker.hidden=true;pendingModifierItem=undefined;pendingModifierIds.clear();
          renderCartView();
        }catch(error){state.textContent=error instanceof Error?error.message:'Could not save order.';}
        finally{save.disabled=false;}
      });
      cartPanel.append(save);
    };
    const renderModifierPicker=()=>{
      modifierPicker.replaceChildren();
      if(!pendingModifierItem){modifierPicker.hidden=true;return;}
      const item=pendingModifierItem;modifierPicker.hidden=false;
      modifierPicker.append(Object.assign(doc.createElement('h3'),{textContent:'Customize '+item.name}));
      for(const group of modifierGroups.filter(row=>row.item_ids.includes(item.id))){
        const groupPanel=doc.createElement('fieldset');groupPanel.className='pos-card';
        const legend=doc.createElement('legend');legend.textContent=group.name+(group.required?' · Required':' · Optional')+' (choose '+group.min_select+'–'+group.max_select+')';groupPanel.append(legend);
        const selectedInGroup=()=>group.options.filter(option=>pendingModifierIds.has(option.id)).length;
        if(!group.required&&group.min_select===0&&group.max_select===1){
          const label=doc.createElement('label');const radio=doc.createElement('input');radio.type='radio';radio.name='modifier-'+group.id;radio.value='';radio.checked=selectedInGroup()===0;
          radio.addEventListener('change',()=>{for(const option of group.options)pendingModifierIds.delete(option.id);});label.append(radio,doc.createTextNode('No selection'));groupPanel.append(label);
        }
        for(const option of group.options){
          const label=doc.createElement('label');label.className='pos-modifier-option';
          const control=doc.createElement('input');control.type=group.max_select===1?'radio':'checkbox';control.name='modifier-'+group.id;control.value=option.id;control.checked=pendingModifierIds.has(option.id);
          control.addEventListener('change',()=>{
            if(control.checked){
              if(group.max_select===1){
                for(const other of group.options)pendingModifierIds.delete(other.id);
              }else if(selectedInGroup()>=group.max_select){
                control.checked=false;state.textContent='Choose no more than '+group.max_select+' option(s) for '+group.name+'.';return;
              }
              pendingModifierIds.add(option.id);
            }else pendingModifierIds.delete(option.id);
            renderModifierPicker();
          });
          const caption=doc.createElement('span');caption.textContent=option.name+(option.price_delta_minor?' · +'+formatMoney(option.price_delta_minor):'');
          label.append(control,caption);groupPanel.append(label);
        }
        modifierPicker.append(groupPanel);
      }
      const actions=doc.createElement('div');actions.className='pos-row';
      const add=doc.createElement('button');add.type='button';add.textContent='Add customized item';
      add.addEventListener('click',()=>{
        try{cart.addItem(item,modifierGroups,[...pendingModifierIds]);pendingModifierItem=undefined;pendingModifierIds.clear();modifierPicker.hidden=true;orderNotice=undefined;state.textContent='Drafts are stored locally and kitchen delivery is attempted over the restaurant LAN.';state.className='pos-status';renderCartView();}
        catch(error){state.textContent=error instanceof Error?error.message:'Modifier selection is invalid.';}
      });
      const cancel=doc.createElement('button');cancel.type='button';cancel.className='pos-remove';cancel.textContent='Cancel';
      cancel.addEventListener('click',()=>{pendingModifierItem=undefined;pendingModifierIds.clear();modifierPicker.hidden=true;});
      actions.append(add,cancel);modifierPicker.append(actions);
    };
    const renderMenuItems=()=>{
      menuItemsGrid.replaceChildren();
      const visibleItems=filterMenuItems(menu,activeCategoryId,menuSearch.value);
      if(!visibleItems.length){
        const empty=doc.createElement('p');empty.className='pos-menu-empty';
        empty.textContent=menu.length?'No menu items match this search or category.':'No active menu items are available for this outlet.';
        menuItemsGrid.append(empty);return;
      }
      for(const item of visibleItems){
        const button=doc.createElement('button');button.className='pos-card pos-menu-item';button.type='button';
        const name=doc.createElement('strong');name.textContent=item.name;
        const price=doc.createElement('small');price.textContent=formatMoney(item.price_minor)+' · Add to order';
        button.append(name,price);button.setAttribute('aria-label','Customize '+item.name+' and add to order');
        button.addEventListener('click',()=>{
          const groups=modifierGroups.filter(group=>group.item_ids.includes(item.id));
          if(!groups.length){
            try{cart.addItem(item,modifierGroups,[]);orderNotice=undefined;state.textContent='Drafts are stored locally and kitchen delivery is attempted over the restaurant LAN.';state.className='pos-status';renderCartView();}
            catch(error){state.textContent=error instanceof Error?error.message:'Could not add item.';}
            return;
          }
          pendingModifierItem=item;pendingModifierIds=new Set();renderModifierPicker();
        });
        menuItemsGrid.append(button);
      }
    };
    const renderCategoryFilters=()=>{
      categoryNav.replaceChildren();
      const filters:Array<[string|null,string]>=[[null,'All items'],...menuCategories.map(category=>[category.id,category.name] as [string,string])];
      for(const [categoryId,label] of filters){
        const button=doc.createElement('button');button.type='button';button.className='pos-category-button';
        button.textContent=label;button.setAttribute('aria-pressed',String(activeCategoryId===categoryId));
        button.addEventListener('click',()=>{activeCategoryId=categoryId;renderCategoryFilters();renderMenuItems();});
        categoryNav.append(button);
      }
    };
    menuSearch.addEventListener('input',renderMenuItems);
    renderCategoryFilters();renderMenuItems();
    const orderLayout=doc.createElement('div');orderLayout.className='pos-order-layout';orderLayout.append(menuPanel,cartPanel);orderPane.append(orderLayout);
    renderCartView();
    const savedPanel=doc.createElement('section');savedPanel.className='pos-card';
    savedPanel.append(Object.assign(doc.createElement('h2'),{textContent:'Saved orders — corrections'}));
    const savedStatus=status(savedPanel,'Corrections require an online owner or manager session and a fresh PIN for every submission.');
    const outboxPanel=doc.createElement('div');savedPanel.append(outboxPanel);
    const savedList=doc.createElement('div');savedList.className='pos-grid';savedPanel.append(savedList);
    const amendmentScope:AmendmentScope={businessId:session.businessId,outletId:session.outletId,deviceId:session.deviceId};
    const renderOutbox=async()=>{
      if(!amendmentOutbox)return;
      const rows=await amendmentOutbox.list(amendmentScope);
      const pending=rows.filter(row=>row.state==='pending'||row.state==='blocked');
      const queue=doc.createElement('div');queue.className='pos-card';
      queue.append(Object.assign(doc.createElement('h3'),{textContent:'Correction sync status'}));
      for(const row of rows){
        const entry=doc.createElement('p');entry.className='pos-status pos-correction';
        entry.textContent=row.amendment.order_id+' · '+row.state.toUpperCase()+(row.lastError?' · '+row.lastError:'');
        queue.append(entry);
      }
      if(!rows.length)status(queue,'No saved-order corrections queued.');
      const canRetry= pending.some(row=>row.state==='pending')&&(session!.role==='owner'||session!.role==='manager');
      const retryPinLabel=doc.createElement('label');retryPinLabel.textContent='Fresh owner/manager PIN to retry';
      const retryPin=doc.createElement('input');retryPin.type='password';retryPin.inputMode='numeric';retryPin.minLength=6;retryPin.maxLength=12;retryPin.autocomplete='off';retryPin.setAttribute('aria-label','Fresh owner or manager PIN to retry correction');retryPinLabel.append(retryPin);
      const retry=doc.createElement('button');retry.textContent='Retry oldest pending correction';retry.disabled=!canRetry;
      retry.addEventListener('click',async()=>{
        const pin=retryPin.value;retryPin.value='';
        if(!isValidStaffPin(pin)){savedStatus.textContent='A valid fresh owner/manager PIN is required.';return;}
        retry.disabled=true;
        try{
          const leaseToken=crypto.randomUUID(),claimed=await amendmentOutbox!.claimNext(amendmentScope,leaseToken);
          if(!claimed){savedStatus.textContent='No pending correction is ready to retry.';return;}
          const result=await sendClaimedAmendment({apiBaseUrl,accessToken:session!.token,pin,scope:amendmentScope,
            record:claimed,leaseToken,outbox:amendmentOutbox!});
          savedStatus.textContent=result.message;await renderOutbox();
        }catch(error){savedStatus.textContent=error instanceof Error?error.message:'Correction retry failed.';}
        finally{retry.disabled=false;}
      });
      if(canRetry)queue.append(retryPinLabel);
      queue.append(retry);outboxPanel.replaceChildren(queue);
    };
    const proposalScope:ProposalScope={businessId:session.businessId,outletId:session.outletId,deviceId:session.deviceId};
    const proposalPanel=doc.createElement('section');proposalPanel.className='pos-card';
    proposalPanel.append(Object.assign(doc.createElement('h3'),{textContent:'Waiter correction proposals'}));
    const proposalStatus=status(proposalPanel,'PENDING SYNC proposals retry automatically when this terminal reconnects. Server validation errors pause for review. No PIN is stored.');
    const proposalRows=doc.createElement('div');proposalRows.className='pos-grid';proposalPanel.append(proposalRows);
    const sendingProposals=new Set<string>();
    const sendProposal=async(row:ProposalRecord)=>{
      const proposalId=row.proposal.proposal_uuid;
      if(sendingProposals.has(proposalId)||disposed)return;
      sendingProposals.add(proposalId);
      let response:Response|undefined;
      try{
        response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/orders/'+encodeURIComponent(row.proposal.order_id)+'/amendment-proposals',{
          method:'POST',headers:{authorization:'Bearer '+session!.token,'content-type':'application/json'},
          body:JSON.stringify(row.proposal),cache:'no-store',
        });
        const result=await response.json() as {proposal_id?:string;state?:string;expires_at?:string;error?:string};
        if(!response.ok)throw new Error(result.error??'Proposal submission failed ('+response.status+').');
        const state=result.state==='accepted'||result.state==='rejected'||result.state==='expired'||
          result.state==='stale'||result.state==='cancelled'?result.state:'awaiting_manager';
        await proposalOutbox!.markServerState(proposalScope,proposalId,{
          state,serverProposalId:result.proposal_id??row.serverProposalId,expiresAt:result.expires_at,
        });
        proposalStatus.textContent=state==='awaiting_manager'?'AWAITING MANAGER — proposal is on the server and ready for review.':
          'Proposal status: '+state.toUpperCase()+'.';
      }catch(error){
        const message=error instanceof Error?error.message:'network error';
        const terminalClientError=!!response&&isTerminalProposalHttpStatus(response.status);
        if(terminalClientError){
          await proposalOutbox!.markBlocked(proposalScope,proposalId,message);
          proposalStatus.textContent='BLOCKED — the server rejected this proposal. Refresh the order and prepare a new proposal; it will not be retried automatically.';
        }else{
          await proposalOutbox!.markPendingSync(proposalScope,proposalId,message);
          proposalStatus.textContent='PENDING SYNC — '+message+'. It will retry when this terminal reconnects.';
        }
      }finally{sendingProposals.delete(proposalId);}
      await renderProposalOutbox();
    };
    const renderProposalOutbox=async()=>{
      if(!proposalOutbox)return;
      const rows=await proposalOutbox.list(proposalScope);proposalRows.replaceChildren();
      if(!rows.length){status(proposalRows,'No waiter correction proposals on this terminal.');return;}
      for(const row of rows){
        const card=doc.createElement('article');card.className='pos-card';
        card.append(Object.assign(doc.createElement('strong'),{textContent:row.proposal.order_id+' · '+row.state.replace('_',' ').toUpperCase()}));
        status(card,'Reason: '+row.proposal.reason+(row.expiresAt?' · Expires '+new Date(row.expiresAt).toLocaleString():'')+(row.lastError?' · '+row.lastError:''));
        if(row.state==='blocked')status(card,'BLOCKED — server validation needs attention. Refresh the saved order and submit a new proposal; this payload is not auto-retried.');
        if(row.state==='pending_sync'||row.state==='draft'){
          const retry=doc.createElement('button');retry.textContent='Retry proposal submission';
          retry.addEventListener('click',()=>void sendProposal(row));card.append(retry);
        }else if(row.state==='awaiting_manager'&&row.serverProposalId){
          const refresh=doc.createElement('button');refresh.textContent='Refresh decision status';
          refresh.addEventListener('click',async()=>{
            refresh.disabled=true;
            try{
              const response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/orders/'+encodeURIComponent(row.proposal.order_id)+'/amendment-proposals/'+encodeURIComponent(row.serverProposalId!),{
                headers:{authorization:'Bearer '+session!.token},cache:'no-store',
              });
              const result=await response.json() as {state?:string;error?:string};
              if(!response.ok)throw new Error(result.error??'Proposal status request failed.');
              if(['accepted','rejected','expired','stale','cancelled'].includes(result.state??'')){
                await proposalOutbox!.markServerState(proposalScope,row.proposal.proposal_uuid,{state:result.state as 'accepted'|'rejected'|'expired'|'stale'|'cancelled'});
                proposalStatus.textContent='Proposal '+result.state!.toUpperCase()+'.';
                await refreshSavedOrders();
              }else proposalStatus.textContent='AWAITING MANAGER — no decision has been recorded yet.';
              await renderProposalOutbox();
            }catch(error){proposalStatus.textContent=error instanceof Error?error.message:'Could not refresh proposal status.';}
            finally{refresh.disabled=false;}
          });card.append(refresh);
          const cancel=doc.createElement('button');cancel.textContent='Cancel proposal';
          cancel.addEventListener('click',async()=>{
            cancel.disabled=true;
            try{
              const response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/orders/'+encodeURIComponent(row.proposal.order_id)+'/amendment-proposals/'+encodeURIComponent(row.serverProposalId!)+'/cancel',{
                method:'POST',headers:{authorization:'Bearer '+session!.token},cache:'no-store',
              });
              const result=await response.json() as {state?:string;error?:string};
              if(!response.ok)throw new Error(result.error??'Could not cancel proposal.');
              await proposalOutbox!.markServerState(proposalScope,row.proposal.proposal_uuid,{state:result.state==='cancelled'?'cancelled':'expired'});
              await renderProposalOutbox();
            }catch(error){proposalStatus.textContent=error instanceof Error?error.message:'Could not cancel proposal.';}
            finally{cancel.disabled=false;}
          });
          card.append(cancel);
        }
        proposalRows.append(card);
      }
    };
    const reconnectTarget=doc.defaultView;
    if(reconnectTarget){
      proposalReconnectSync=new ProposalReconnectSync(reconnectTarget,async()=>{
        if(disposed||!proposalOutbox)return;
        await flushPendingProposals(proposalOutbox,proposalScope,sendProposal);
      });
      proposalReconnectSync.start();
    }
    const managerPanel=doc.createElement('section');managerPanel.className='pos-card';
    managerPanel.append(Object.assign(doc.createElement('h3'),{textContent:'Manager approval queue'}));
    const managerStatus=status(managerPanel,'A waiter or cashier keeps this terminal session active. A manager enters their own ID and fresh PIN to review proposals.');
    const managerForm=doc.createElement('form');managerForm.className='pos-order-fields';
    const managerIdLabel=doc.createElement('label');managerIdLabel.textContent='Manager / owner staff ID';
    const managerId=doc.createElement('input');managerId.required=true;managerIdLabel.append(managerId);
    const managerPinLabel=doc.createElement('label');managerPinLabel.textContent='Manager PIN (6–12 digits)';
    const managerPin=doc.createElement('input');managerPin.type='password';managerPin.inputMode='numeric';managerPin.minLength=6;managerPin.maxLength=12;managerPin.autocomplete='off';managerPin.setAttribute('aria-label','Fresh manager PIN, 6 to 12 digits');managerPin.required=true;managerPinLabel.append(managerPin);
    const loadQueue=doc.createElement('button');loadQueue.textContent='Load approval queue';managerForm.append(managerIdLabel,managerPinLabel,loadQueue);
    managerPanel.append(managerForm);
    const managerQueue=doc.createElement('div');managerQueue.className='pos-grid';managerPanel.append(managerQueue);
    const renderManagerQueue=(items:Array<{
      proposal_id:string;order_id:string;expected_revision:number;proposal:AmendmentProposalDraft;
      expires_at:string;requester:{user_id:string;display_name:string};
      order:{order_number:string;revision_number:number;order_type:string;dining_table_id:string|null;notes:string|null;total_minor:number;currency:string};
    }>)=>{
      managerQueue.replaceChildren();
      if(!items.length){status(managerQueue,'No pending manager approvals.');return;}
      for(const item of items){
        const card=doc.createElement('article');card.className='pos-card';
        card.append(Object.assign(doc.createElement('h3'),{textContent:item.order.order_number+' · revision '+item.expected_revision}));
        status(card,'Requested by '+item.requester.display_name+' · '+item.requester.user_id+' · expires '+new Date(item.expires_at).toLocaleString());
        status(card,'Reason: '+item.proposal.reason);
        const before=currentSavedOrders.find(order=>order.id===item.order_id);
        const beforeMatchesRevision=hasMatchingApprovalRevision(item.expected_revision,before?.revision_number);
        const beforePanel=doc.createElement('div');beforePanel.className='pos-card';
        beforePanel.append(Object.assign(doc.createElement('strong'),{textContent:'Before'}));
        if(before){
          status(beforePanel,'Current revision '+before.revision_number+' · '+(beforeMatchesRevision?'matches proposal revision':'does not match proposal revision')+' · '+before.order_type.replace('_',' ')+' · table '+(before.dining_table_id??'—')+' · '+(before.notes??'No order notes'));
          status(beforePanel,'Current total: '+formatMoney(before.total_minor,before.currency));
          for(const line of before.lines){
            const modifiers=line.modifiers.map(id=>modifierGroups.flatMap(group=>group.options).find(option=>option.id===id)?.name??id);
            status(beforePanel,line.quantity+' × '+line.item_name_snapshot+(modifiers.length?' · '+modifiers.join(', '):'')+' · '+(line.notes??'No prep note'));
          }
        }else status(beforePanel,'Current order lines unavailable; refresh saved orders before approving.');
        const afterPanel=doc.createElement('div');afterPanel.className='pos-card';
        afterPanel.append(Object.assign(doc.createElement('strong'),{textContent:'After (proposed)'}));
        status(afterPanel,item.proposal.order_type.replace('_',' ')+' · table '+(item.proposal.dining_table_id??'—')+' · '+(item.proposal.notes??'No order notes'));
        status(afterPanel,'Final total and tax will be recalculated by the server if approved. Approval does not record a payment.');
        for(const line of item.proposal.lines){
          const name=menu.find(entry=>entry.id===line.item_id)?.name??line.item_id;
          const modifiers=line.modifiers.map(id=>modifierGroups.flatMap(group=>group.options).find(option=>option.id===id)?.name??id);
          status(afterPanel,line.quantity+' × '+name+(modifiers.length?' · '+modifiers.join(', '):'')+(line.notes?' · '+line.notes:''));
        }
        card.append(beforePanel,afterPanel);
        const actions=doc.createElement('div');actions.className='pos-card';
        const pinLabel=doc.createElement('label');pinLabel.textContent='Fresh manager PIN';
        const pin=doc.createElement('input');pin.type='password';pin.inputMode='numeric';pin.minLength=6;pin.maxLength=12;pin.autocomplete='off';pin.required=true;pin.setAttribute('aria-label','Fresh manager PIN for this decision');pinLabel.append(pin);
        const rejectionLabel=doc.createElement('label');rejectionLabel.textContent='Rejection reason (required to reject)';
        const rejection=doc.createElement('textarea');rejection.rows=2;rejection.maxLength=500;rejection.setAttribute('aria-label','Reason for rejecting this correction');rejectionLabel.append(rejection);
        const approve=doc.createElement('button');approve.textContent='Approve correction';approve.disabled=!beforeMatchesRevision;
        if(!beforeMatchesRevision)status(actions,'Approval is disabled until the current order is loaded at the proposal revision. Reload the queue after refreshing saved orders.');
        const reject=doc.createElement('button');reject.textContent='Reject proposal';reject.className='pos-remove';
        const decide=async(decision:'approve'|'reject')=>{
          const freshPin=pin.value;pin.value='';
          if(!isValidStaffPin(freshPin)){managerStatus.textContent='Enter a fresh 6–12 digit manager PIN.';return;}
          if(decision==='reject'&&!rejection.value.trim()){managerStatus.textContent='A rejection reason is required.';return;}
          approve.disabled=true;reject.disabled=true;
          try{
            const response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/orders/'+encodeURIComponent(item.order_id)+'/amendment-proposals/'+encodeURIComponent(item.proposal_id)+'/'+decision,{
              method:'POST',headers:{authorization:'Bearer '+session!.token,'content-type':'application/json'},
              body:JSON.stringify({manager_user_id:managerId.value.trim(),pin:freshPin,...(decision==='reject'?{reason:rejection.value.trim()}:{})}),
              cache:'no-store',
            });
            const result=await response.json() as {state?:string;error?:string};
            if(!response.ok)throw new Error(result.error??'Manager decision failed ('+response.status+').');
            if(result.state==='accepted'||result.state==='rejected'){
              try{
                const localProposal=(await proposalOutbox!.list(proposalScope)).find(row=>row.proposal.proposal_uuid===item.proposal.proposal_uuid);
                if(localProposal)await proposalOutbox!.markServerState(proposalScope,item.proposal.proposal_uuid,{state:result.state});
              }catch{/* The server decision is authoritative; a later status refresh can reconcile local storage. */}
            }
            managerStatus.textContent=decision==='approve'?'APPROVED — order and KDS correction have been updated.':'REJECTED — order remains unchanged.';
            card.remove();await refreshSavedOrders();await renderProposalOutbox();
          }catch(error){managerStatus.textContent=error instanceof Error?error.message:'Manager decision failed.';}
          finally{approve.disabled=false;reject.disabled=false;}
        };
        approve.addEventListener('click',()=>void decide('approve'));
        reject.addEventListener('click',()=>void decide('reject'));
        actions.append(pinLabel,approve,rejectionLabel,reject);card.append(actions);managerQueue.append(card);
      }
    };
    managerForm.addEventListener('submit',async event=>{
      event.preventDefault();loadQueue.disabled=true;
      const pin=managerPin.value;managerPin.value='';
      if(!isValidStaffPin(pin)){managerStatus.textContent='A valid 6–12 digit manager PIN is required.';loadQueue.disabled=false;return;}
      try{
        const response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/amendment-proposals/manager-queue',{
          method:'POST',headers:{authorization:'Bearer '+session!.token,'content-type':'application/json'},
          body:JSON.stringify({manager_user_id:managerId.value.trim(),pin}),cache:'no-store',
        });
        const result=await response.json() as {proposals?:Parameters<typeof renderManagerQueue>[0];error?:string};
        if(!response.ok)throw new Error(result.error??'Could not load manager queue ('+response.status+').');
        currentSavedOrders=[];
        const orderResponse=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/orders',{headers:{authorization:'Bearer '+session!.token},cache:'no-store'});
        if(orderResponse.ok){const orderData=await orderResponse.json() as {orders?:SavedOrder[]};currentSavedOrders=Array.isArray(orderData.orders)?orderData.orders:[];}
        renderManagerQueue(Array.isArray(result.proposals)?result.proposals:[]);
        managerStatus.textContent='Manager identity verified. Review each before/after change and enter a fresh PIN for every decision.';
      }catch(error){managerStatus.textContent=error instanceof Error?error.message:'Could not load manager queue.';}
      finally{loadQueue.disabled=false;}
    });
    if(session.role==='waiter'||session.role==='cashier')savedPanel.append(managerPanel);
    savedPanel.append(proposalPanel);
    const renderCorrectionEditor=(order:SavedOrder)=>{
      const editor=doc.createElement('section');editor.className='pos-card';
      editor.append(Object.assign(doc.createElement('h3'),{textContent:'Correct '+order.order_number+' · revision '+order.revision_number}));
      const canAuthorize=session!.role==='owner'||session!.role==='manager';
      const canPropose=session!.role==='waiter'||session!.role==='cashier';
      if(canPropose)status(editor,'Submit this correction for manager approval. Your waiter session stays active; no order changes until a manager approves.');
      else if(!canAuthorize)status(editor,'This staff role cannot submit or authorize saved-order corrections.');
      const initialLines=order.lines.map(line=>{
        const options=modifierGroups.flatMap(group=>group.options).filter(option=>line.modifiers.includes(option.id));
        return {line_id:line.id,item_id:line.item_id,item_name:line.item_name_snapshot,quantity:line.quantity,
          unit_price_minor:line.unit_price_minor,modifiers:options,notes:line.notes};
      });
      const correctionCart=new WaiterOrderCart({order_type:order.order_type,dining_table_id:order.dining_table_id,
        notes:order.notes,lines:initialLines});
      const type=doc.createElement('select');
      for(const value of ['takeaway','dine_in','delivery'] as const){const option=doc.createElement('option');option.value=value;option.textContent=value.replace('_',' ');type.append(option);}
      type.value=order.order_type;
      const typeLabel=doc.createElement('label');typeLabel.textContent='Order type';typeLabel.append(type);
      const table=doc.createElement('input');table.placeholder='Dining table ID';table.value=order.dining_table_id??'';table.setAttribute('aria-label','Dining table ID');
      const tableLabel=doc.createElement('label');tableLabel.textContent='Dining table';tableLabel.append(table);
      const orderNotes=doc.createElement('textarea');orderNotes.placeholder='Order notes';orderNotes.value=order.notes??'';orderNotes.setAttribute('aria-label','Order notes');
      const orderNotesLabel=doc.createElement('label');orderNotesLabel.textContent='Order notes';orderNotesLabel.append(orderNotes);
      const reasonInput=doc.createElement('textarea');reasonInput.required=true;reasonInput.rows=2;reasonInput.maxLength=500;reasonInput.placeholder='Explain why this correction is needed';reasonInput.setAttribute('aria-label','Reason for saved-order correction');
      const reasonLabel=doc.createElement('label');reasonLabel.textContent='Correction reason (required)';reasonLabel.append(reasonInput);
      editor.append(typeLabel,tableLabel,orderNotesLabel,reasonLabel);
      let directPin:HTMLInputElement|undefined;
      if(canAuthorize){
        const directPinLabel=doc.createElement('label');directPinLabel.textContent='Fresh owner/manager PIN (6–12 digits)';
        directPin=doc.createElement('input');directPin.type='password';directPin.inputMode='numeric';directPin.minLength=6;directPin.maxLength=12;directPin.autocomplete='off';directPin.setAttribute('aria-label','Fresh owner or manager PIN');
        directPinLabel.append(directPin);editor.append(directPinLabel);
      }
            const linesPanel=doc.createElement('div');linesPanel.className='pos-grid';editor.append(linesPanel);
      const renderLines=()=>{
        linesPanel.replaceChildren();
        for(const line of correctionCart.snapshot().lines){
          const card=doc.createElement('article');card.className='pos-card';
          card.append(Object.assign(doc.createElement('strong'),{textContent:line.item_name}));
          const qty=doc.createElement('input');qty.type='number';qty.min='0';qty.max='999';qty.value=String(line.quantity);qty.setAttribute('aria-label','Quantity');
          qty.addEventListener('change',()=>{try{correctionCart.setQuantity(line.line_id,Number(qty.value));renderLines();}catch(e){savedStatus.textContent=e instanceof Error?e.message:'Invalid quantity.';}});
          card.append(qty);
          const note=doc.createElement('textarea');note.value=line.notes??'';note.placeholder='Preparation notes';note.addEventListener('change',()=>correctionCart.setLineNotes(line.line_id,note.value||null));card.append(note);
          for(const group of modifierGroups.filter(g=>g.item_ids.includes(line.item_id))){
            const label=doc.createElement('label');label.textContent=group.name;
            const select=doc.createElement('select');select.multiple=true;
            for(const option of group.options){const opt=doc.createElement('option');opt.value=option.id;opt.textContent=option.name;opt.selected=line.modifiers.some(m=>m.id===option.id);select.append(opt);}
            select.addEventListener('change',()=>{
              const currentLine=correctionCart.snapshot().lines.find(row=>row.line_id===line.line_id);
              const selected=new Set((currentLine?.modifiers??[]).map(m=>m.id));
              for(const option of group.options)selected.delete(option.id);
              for(const option of Array.from(select.selectedOptions))selected.add(option.value);
              try{correctionCart.setLineModifiers(line.line_id,modifierGroups,[...selected]);}catch(e){savedStatus.textContent=e instanceof Error?e.message:'Invalid modifiers.';select.value='';}
            });
            label.append(select);card.append(label);
          }
          const remove=doc.createElement('button');remove.textContent='Remove item';remove.addEventListener('click',()=>{correctionCart.removeLine(line.line_id);renderLines();});card.append(remove);
          linesPanel.append(card);
        }
      };
      renderLines();
      const addRow=doc.createElement('div');addRow.className='pos-row';
      const itemSelect=doc.createElement('select');
      const placeholder=doc.createElement('option');placeholder.value='';placeholder.textContent='Add menu item';itemSelect.append(placeholder);
      for(const item of menu){const option=doc.createElement('option');option.value=item.id;option.textContent=item.name;itemSelect.append(option);}
      const addModifierPanel=doc.createElement('div');addModifierPanel.className='pos-grid';
      const renderAddModifiers=()=>{
        addModifierPanel.replaceChildren();
        const item=menu.find(row=>row.id===itemSelect.value);if(!item)return;
        for(const group of modifierGroups.filter(g=>g.item_ids.includes(item.id))){
          const label=doc.createElement('label');label.textContent=group.name+(group.required?' (required)':'');
          const select=doc.createElement('select');select.multiple=true;select.dataset.groupId=group.id;
          for(const option of group.options){const opt=doc.createElement('option');opt.value=option.id;opt.textContent=option.name;select.append(opt);}
          label.append(select);addModifierPanel.append(label);
        }
      };
      itemSelect.addEventListener('change',renderAddModifiers);
      const add=doc.createElement('button');add.textContent='Add item';add.addEventListener('click',()=>{
        const item=menu.find(row=>row.id===itemSelect.value);if(!item)return;
        const selected=Array.from(addModifierPanel.querySelectorAll('select')).flatMap(select=>Array.from((select as HTMLSelectElement).selectedOptions).map(option=>option.value));
        try{correctionCart.addItem(item,modifierGroups,selected);renderLines();itemSelect.value='';addModifierPanel.replaceChildren();}
        catch(e){savedStatus.textContent=e instanceof Error?e.message:'Could not add item.';}
      });
      addRow.append(itemSelect,add);editor.append(addRow,addModifierPanel);
      const submit=doc.createElement('button');submit.textContent=canPropose?'Send to manager for approval':'Submit correction';submit.disabled=!canAuthorize&&!canPropose;
      submit.addEventListener('click',async()=>{
        submit.disabled=true;
        try{
          if(correctionCart.snapshot().lines.length===0)throw new Error('A saved order must retain at least one active item.');
          correctionCart.setOrderDetails({order_type:type.value as SavedOrder['order_type'],
            dining_table_id:type.value==='dine_in'?table.value.trim():null,notes:orderNotes.value||null});
          const reason=reasonInput.value.trim();
          if(!reason)throw new Error('A correction reason is required.');
          if(canPropose){
            const snapshot=correctionCart.snapshot();
            const originalLineIds=new Set(order.lines.map(line=>line.id));
            const proposal:AmendmentProposalDraft={
              proposal_uuid:crypto.randomUUID(),order_id:order.id,expected_revision:order.revision_number,
              reason:reason.trim(),order_type:snapshot.order_type,dining_table_id:snapshot.dining_table_id,
              notes:snapshot.notes,
              lines:snapshot.lines.map(line=>({
                ...(originalLineIds.has(line.line_id)?{line_id:line.line_id}:{}),
                item_id:line.item_id,quantity:line.quantity,modifiers:line.modifiers.map(option=>option.id),notes:line.notes,
              })),
            };
            const local=await proposalOutbox!.enqueue(amendmentScope,proposal);
            await proposalOutbox!.markPendingSync(amendmentScope,proposal.proposal_uuid);
            savedStatus.textContent='PENDING SYNC — correction saved on this device; no order change has been made.';
            await sendProposal({...local,state:'pending_sync'});
            const latest=(await proposalOutbox!.list(proposalScope)).find(row=>row.proposal.proposal_uuid===proposal.proposal_uuid);
            if(latest?.state==='awaiting_manager'){
              savedStatus.textContent='AWAITING MANAGER — proposal submitted. Your waiter session remains active; the order is unchanged until approval.';
              editor.remove();await refreshSavedOrders();
            }else if(latest?.state==='blocked'){
              savedStatus.textContent='BLOCKED — the server rejected this proposal. Refresh the saved order and prepare a new proposal.';
            }else{
              savedStatus.textContent='PENDING SYNC — the proposal is saved locally and will retry with the same ID and payload when connectivity returns.';
            }
            return;
          }
          const pin=directPin?.value??'';
          if(directPin)directPin.value='';
          if(!isValidStaffPin(pin))throw new Error('A valid owner/manager PIN is required.');
          const authorizer:CorrectionAuthorizer={async authorize(){return {actor:{staff_user_id:session!.staffId,role:session!.role as 'owner'|'manager'},
            verified_offline:false,authorized_at:new Date().toISOString()};}};
          const amendment=await authorizeOrderCorrection({orderId:order.id,expectedRevision:order.revision_number,
            replacement:correctionCart.snapshot(),reason,authorizer});
          const row=await amendmentOutbox!.enqueue(amendmentScope,amendment);
          const leaseToken=crypto.randomUUID(),claimed=await amendmentOutbox!.claimNext(amendmentScope,leaseToken);
          if(!claimed)throw new Error('Correction is queued and will remain pending until it can be submitted.');
          if(claimed.amendment.amendment_id!==row.amendment.amendment_id){await amendmentOutbox!.recordFailure(amendmentScope,claimed.amendment.amendment_id,leaseToken,'An earlier correction must be submitted first.',false);throw new Error('Correction queued; retry the oldest pending correction first.');}
          const result=await sendClaimedAmendment({apiBaseUrl,accessToken:session!.token,pin,scope:amendmentScope,
            record:claimed,leaseToken,outbox:amendmentOutbox!});
          savedStatus.textContent=result.message;await renderOutbox();
          if(result.state==='accepted'){editor.remove();await refreshSavedOrders();}
        }catch(error){savedStatus.textContent=error instanceof Error?error.message:'Correction could not be submitted.';}
        finally{submit.disabled=false;}
      });
      editor.append(submit);savedPanel.append(editor);
    };
    const refreshSavedOrders=async()=>{
      savedList.replaceChildren();
      const response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/orders',{headers:{authorization:'Bearer '+session!.token},cache:'no-store'});
      if(!response.ok)throw new Error('Saved orders request failed ('+response.status+').');
      const data=await response.json() as {orders?:SavedOrder[]};
      const orders=Array.isArray(data.orders)?data.orders:[];currentSavedOrders=orders;
      if(!orders.length)status(savedList,'No open, unpaid saved orders are available for correction.');
      for(const order of orders){
        const card=doc.createElement('article');card.className='pos-card';
        card.append(Object.assign(doc.createElement('strong'),{textContent:order.order_number+' · '+order.status.toUpperCase()}));
        status(card,order.order_type.replace('_',' ')+' · revision '+order.revision_number+' · '+formatMoney(order.total_minor,order.currency));
        for(const line of order.lines)status(card,line.quantity+' × '+line.item_name_snapshot);
        const edit=doc.createElement('button');edit.textContent='Correct saved order';edit.addEventListener('click',()=>renderCorrectionEditor(order));card.append(edit);savedList.append(card);
      }
    };
    const refreshSaved=doc.createElement('button');refreshSaved.textContent='Refresh saved orders';
    refreshSaved.addEventListener('click',()=>void refreshSavedOrders().catch(error=>{savedStatus.textContent=error instanceof Error?error.message:'Could not load saved orders.';}));
    savedPanel.append(refreshSaved);correctionsPane.append(savedPanel);panel.append(correctionsPane);content.replaceChildren(panel);
    void refreshSavedOrders().catch(error=>{savedStatus.textContent=error instanceof Error?error.message:'Could not load saved orders.';});
    void renderOutbox();
    void renderProposalOutbox();

  };
  renderPairing();
  return cleanup;
}
