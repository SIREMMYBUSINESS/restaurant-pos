import { CapacitorNativeSecureStorageBridge } from './native-secure-storage';
import { DevicePairingClient, NativeDeviceCredentialStore, mountDevicePairingScreen, type PairedDevice } from './device-pairing';
import { loginPosStaff, type PosStaffSession } from './pos-session';
import { IndexedDbOrderOutbox } from './offline/order-outbox';
import { FetchLocalKitchenTransport, IndexedDbLocalKitchenStore, LocalKitchenCoordinator } from './offline/local-kitchen';
import { PosOrderKitchenHost, createCloudKdsStatusReconciler, createCloudKdsTicketResolver } from './offline/pos-order-kitchen-host';
import type { KitchenStatus, LocalKitchenOrder } from '../src/local-kitchen-hub';

const css = `
:root{font-family:system-ui,sans-serif;color:#172554;background:#f8fafc}*{box-sizing:border-box}
.pos{max-width:960px;margin:auto;padding:22px}.pos form,.pos section{display:grid;gap:12px}
.pos label{display:grid;gap:5px;font-weight:600}.pos input,.pos select,.pos textarea{font:inherit;padding:10px;border:1px solid #94a3b8;border-radius:8px}
.pos button{font:inherit;padding:10px 14px;border:0;border-radius:8px;background:#172554;color:white;cursor:pointer}
.pos button:disabled{opacity:.5}.pos-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}
.pos-card{background:white;border:1px solid #cbd5e1;border-radius:10px;padding:12px}
.pos-status{padding:12px;background:#e2e8f0;border-radius:8px}.pos-pending{background:#fffbeb;border:1px solid #f59e0b}
.pos-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
`;

type MenuItem = {id:string;name:string;price_minor:number;preparation_station:string;description?:string|null};
type Session = PosStaffSession;
type Host = PosOrderKitchenHost;

export function mountPosApplication(root: HTMLElement): () => void {
  const doc=root.ownerDocument;
  const style=doc.createElement('style'); style.textContent=css;
  const app=doc.createElement('main'); app.className='pos';
  const heading=doc.createElement('h1'); heading.textContent='Restaurant POS';
  const content=doc.createElement('section'); app.append(heading,content); root.replaceChildren(style,app);
  let disposed=false, pairing:DevicePairingClient|undefined, paired:PairedDevice|undefined;
  let hubUrl='', apiBaseUrl='', session:Session|undefined, host:Host|undefined;
  let menu:MenuItem[]=[];
  const cart=new Map<string,number>();
  const cleanup=()=>{disposed=true;host?.stop();root.replaceChildren();};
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
      content.replaceChildren();status(content,'Pairing and staff sign-in require the installed Android or iOS app with native secure storage. Browser storage is not used for bearer credentials.');return;
    }
    const form=doc.createElement('form');form.append(Object.assign(doc.createElement('h2'),{textContent:'Pair this POS device'}));
    const address=input(form,'Restaurant hub HTTPS address','hub','url');address.placeholder='https://restaurant-hub.local:4318';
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
        mountDevicePairingScreen(panel,{client:pairing,onPaired:device=>{paired=device;renderLogin();}});
      }catch(error){message.textContent=error instanceof Error?error.message:'Invalid hub address.';}
    });
    content.replaceChildren(form);
  };
  const renderLogin=()=>{
    if(!paired||!pairing)return;
    const form=doc.createElement('form');form.append(Object.assign(doc.createElement('h2'),{textContent:'Staff sign in'}));
    const api=input(form,'POS API base URL','api','url');api.placeholder='https://pos-api.example.com';
    const slug=input(form,'Business slug','slug');
    const staff=input(form,'Staff user ID','staff');
    const outlet=input(form,'Outlet ID','outlet');outlet.value=paired.outletId;
    const pin=input(form,'Staff PIN (6–12 digits)','pin','password');pin.inputMode='numeric';pin.minLength=6;pin.maxLength=12;
    const label=input(form,'Device label','device');label.value=paired.deviceLabel;
    const submit=doc.createElement('button');submit.textContent='Sign in and open orders';form.append(submit);
    const message=status(form,'Session scope must match the paired hub business and outlet.');
    form.addEventListener('submit',async event=>{
      event.preventDefault();submit.disabled=true;
      try{
        apiBaseUrl=api.value.trim();
        const loggedIn=await loginPosStaff({apiBaseUrl,businessSlug:slug.value,staffUserId:staff.value,outletId:outlet.value,pin:pin.value,deviceLabel:label.value});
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
    const response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/catalog',{headers:{authorization:'Bearer '+session.token},cache:'no-store'});
    if(!response.ok)throw new Error('Catalog request failed ('+response.status+').');
    const data=await response.json() as {items?:MenuItem[]};
    menu=Array.isArray(data.items)?data.items:[];
    renderOrders();
  };
  const renderOrders=()=>{
    if(!session||!host)return;
    const panel=doc.createElement('section');
    const top=doc.createElement('div');top.className='pos-row';
    const who=doc.createElement('p');who.textContent=session.displayName+' · '+session.role;
    const logout=doc.createElement('button');logout.textContent='End session';
    logout.addEventListener('click',async()=>{
      const token=session?.token;host?.stop();host=undefined;
      try{await fetch(apiBaseUrl.replace(/\/+$/,'')+'/auth/logout',{method:'POST',headers:{authorization:'Bearer '+token}});}catch{}
      session=undefined;cart.clear();renderLogin();
    });
    top.append(who,logout);panel.append(top);
    const state=status(panel,'Drafts are stored locally and kitchen delivery is attempted over the restaurant LAN.');
    if(session.role==='kitchen'){
      const list=doc.createElement('div');list.className='pos-grid';
      const refresh=async()=>{
        list.replaceChildren();
        const token=await pairing!.credential(paired!.deviceId);
        if(!token){status(list,'Local hub credential expired. Pair this device again.');return;}
        const transport=new FetchLocalKitchenTransport(hubUrl,()=>token.token);
        try{
          let localAvailable=true;
          const tickets=await transport.list().catch(error=>{localAvailable=false;status(list,error instanceof Error?error.message:'Unable to load local kitchen tickets.');return [];});
          for(const ticket of tickets){
            const card=doc.createElement('article');card.className='pos-card';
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
            list.append(card);
          }
          if(localAvailable&&!tickets.length)status(list,'No local kitchen tickets yet.');
          // Cloud KDS is authoritative for accepted orders. Render its immutable
          // original lines and append-only correction feed alongside local drafts.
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
            const cloudTickets=Array.isArray(cloudData.tickets)?cloudData.tickets:[];
            const heading=doc.createElement('h3');heading.textContent='Accepted cloud orders';list.append(heading);
            const correctionText=(event:Record<string,unknown>)=>{
              const label=typeof event.label==='string'?event.label:'UPDATED';
              const actor=event.actor as {display_name?:string;role?:string}|null;
              const before=event.before===null?'':JSON.stringify(event.before);
              const after=event.after===null?'':JSON.stringify(event.after);
              return label+' · '+(actor?.display_name??'Staff')+' · '+String(event.created_at??'')+
                (before?'\\nBefore: '+before:'')+(after?'\\nAfter: '+after:'');
            };
            for(const ticket of cloudTickets){
              const card=doc.createElement('article');card.className='pos-card';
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
                const section=doc.createElement('section');
                const heading=doc.createElement('strong');heading.textContent='Corrections';section.append(heading);
                for(const event of corrections){
                  const entry=doc.createElement('p');entry.className='pos-status';
                  entry.textContent=correctionText(event);section.append(entry);
                }
                card.append(section);
              }
              list.append(card);
            }
            if(!cloudTickets.length)status(list,'No accepted cloud kitchen tickets.');
          }catch(error){status(list,error instanceof Error?error.message:'Unable to load accepted cloud KDS tickets.');}
        }catch(error){status(list,error instanceof Error?error.message:'Unable to load local kitchen tickets.');}
      };
      const button=doc.createElement('button');button.textContent='Refresh kitchen tickets';button.addEventListener('click',()=>void refresh());
      panel.append(Object.assign(doc.createElement('h2'),{textContent:'Kitchen display'}),button,list);content.replaceChildren(panel);void refresh();return;
    }
    if(!['waiter','owner','manager','cashier'].includes(session.role)){
      status(panel,'This staff role cannot create orders.');content.replaceChildren(panel);return;
    }
    panel.append(Object.assign(doc.createElement('h2'),{textContent:'Create order'}));
    const orderType=doc.createElement('select');
    for(const value of ['takeaway','dine_in','delivery']){const option=doc.createElement('option');option.value=value;option.textContent=value.replace('_',' ');orderType.append(option);}
    const table=doc.createElement('input');table.placeholder='Dining table ID (required for dine-in)';
    const notes=doc.createElement('textarea');notes.placeholder='Order notes';panel.append(orderType,table,notes);
    const menuPanel=doc.createElement('div');menuPanel.className='pos-grid';
    for(const item of menu){
      const button=doc.createElement('button');button.className='pos-card';
      button.textContent=item.name+' · '+(item.price_minor/100).toFixed(2)+' · Add';
      button.addEventListener('click',()=>{cart.set(item.id,(cart.get(item.id)||0)+1);renderOrders();});menuPanel.append(button);
    }
    panel.append(menuPanel);
    const cartPanel=doc.createElement('section');cartPanel.className='pos-card';
    cartPanel.append(Object.assign(doc.createElement('h3'),{textContent:'Order items'}));
    for(const [id,quantity] of cart){const item=menu.find(row=>row.id===id);if(item)status(cartPanel,quantity+' × '+item.name);}
    const save=doc.createElement('button');save.textContent='Save draft and send to kitchen';save.disabled=cart.size===0;
    save.addEventListener('click',async()=>{
      save.disabled=true;
      try{
        if(orderType.value==='dine_in'&&!table.value.trim())throw new Error('Dining table ID is required for dine-in.');
        const lines=[...cart.entries()].map(([id,quantity])=>{const item=menu.find(row=>row.id===id)!;return {item_id:id,quantity,item};});
        const localOrder:LocalKitchenOrder={
          orderType:orderType.value as LocalKitchenOrder['orderType'],
          tableName:orderType.value==='dine_in'?table.value.trim():null,
          notes:notes.value||null,
          lines:lines.map(line=>({itemId:line.item_id,name:line.item.name,quantity:line.quantity,station:line.item.preparation_station})),
        };
        const result=await host!.saveDraft({
          order_type:localOrder.orderType,
          ...(localOrder.tableName?{dining_table_id:localOrder.tableName}:{}),
          ...(notes.value?{notes:notes.value}:{}),
          lines:lines.map(line=>({item_id:line.item_id,quantity:line.quantity})),
          local_kitchen_order:localOrder,
        });
        if(result.state==='succeeded')state.textContent='Cloud accepted. Order is now a sale; no payment has been recorded.';
        else{state.textContent='PENDING SYNC — saved locally and sent to the kitchen hub. This is not a sale and cannot be charged.';state.classList.add('pos-pending');}
        cart.clear();renderOrders();
      }catch(error){state.textContent=error instanceof Error?error.message:'Could not save order.';}
      finally{save.disabled=false;}
    });
    cartPanel.append(save);panel.append(cartPanel);content.replaceChildren(panel);
  };
  renderPairing();
  return cleanup;
}
