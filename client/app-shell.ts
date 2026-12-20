import { CapacitorNativeSecureStorageBridge } from './native-secure-storage';
import { DevicePairingClient, NativeDeviceCredentialStore, mountDevicePairingScreen, type PairedDevice } from './device-pairing';
import { loginPosStaff, type PosStaffSession } from './pos-session';
import { IndexedDbOrderOutbox } from './offline/order-outbox';
import { FetchLocalKitchenTransport, IndexedDbLocalKitchenStore, LocalKitchenCoordinator } from './offline/local-kitchen';
import { PosOrderKitchenHost, createCloudKdsStatusReconciler, createCloudKdsTicketResolver } from './offline/pos-order-kitchen-host';
import type { KitchenStatus, LocalKitchenOrder } from '../src/local-kitchen-hub';
import { WaiterOrderCart, authorizeOrderCorrection, type CorrectionAuthorizer, type ModifierGroup } from './order-entry';
import { IndexedDbAmendmentOutbox, type AmendmentScope } from './offline/amendment-outbox';
import { sendClaimedAmendment } from './offline/amendment-sync';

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
type SavedOrder = {id:string;order_number:string;order_type:'dine_in'|'takeaway'|'delivery';dining_table_id:string|null;notes:string|null;status:string;revision_number:number;total_minor:number;currency:string;created_at:string;lines:Array<{id:string;item_id:string;item_name_snapshot:string;quantity:number;unit_price_minor:number;line_total_minor:number;notes:string|null;modifiers:string[]}>};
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
  let menu:MenuItem[]=[], modifierGroups:ModifierGroup[]=[], amendmentOutbox:IndexedDbAmendmentOutbox|undefined;
  const cart=new Map<string,number>();
  const cleanup=()=>{disposed=true;host?.stop();amendmentOutbox?.close();amendmentOutbox=undefined;root.replaceChildren();};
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
    amendmentOutbox=new IndexedDbAmendmentOutbox();await amendmentOutbox.open();
    const response=await fetch(apiBaseUrl.replace(/\/+$/,'')+'/catalog',{headers:{authorization:'Bearer '+session.token},cache:'no-store'});
    if(!response.ok)throw new Error('Catalog request failed ('+response.status+').');
    const data=await response.json() as {items?:MenuItem[];modifier_groups?:ModifierGroup[]};
    menu=Array.isArray(data.items)?data.items:[];modifierGroups=Array.isArray(data.modifier_groups)?data.modifier_groups:[];
    renderOrders();
  };
  const renderOrders=()=>{
    if(!session||!host)return;
    const panel=doc.createElement('section');
    const top=doc.createElement('div');top.className='pos-row';
    const who=doc.createElement('p');who.textContent=session.displayName+' · '+session.role;
    const logout=doc.createElement('button');logout.textContent='End session';
    logout.addEventListener('click',async()=>{
      const token=session?.token;host?.stop();host=undefined;amendmentOutbox?.close();amendmentOutbox=undefined;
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
                (before?'\nBefore: '+before:'')+(after?'\nAfter: '+after:'');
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
    cartPanel.append(save);panel.append(cartPanel);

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
        const entry=doc.createElement('p');entry.className='pos-status';
        entry.textContent=row.amendment.order_id+' · '+row.state.toUpperCase()+(row.lastError?' · '+row.lastError:'');
        queue.append(entry);
      }
      if(!rows.length)status(queue,'No saved-order corrections queued.');
      const retry=doc.createElement('button');retry.textContent='Retry oldest pending correction';retry.disabled=!pending.some(row=>row.state==='pending')||session!.role!=='owner'&&session!.role!=='manager';
      retry.addEventListener('click',async()=>{
        const pin=doc.defaultView?.prompt('Re-enter the existing owner/manager PIN to retry this correction (6–12 digits).')??'';
        if(!/^\d{6,12}$/.test(pin)){savedStatus.textContent='A valid fresh owner/manager PIN is required.';return;}
        const leaseToken=crypto.randomUUID(),claimed=await amendmentOutbox!.claimNext(amendmentScope,leaseToken);
        if(!claimed){savedStatus.textContent='No pending correction is ready to retry.';return;}
        const result=await sendClaimedAmendment({apiBaseUrl,accessToken:session!.token,pin,scope:amendmentScope,
          record:claimed,leaseToken,outbox:amendmentOutbox!});
        savedStatus.textContent=result.message;await renderOutbox();
      });
      queue.append(retry);outboxPanel.replaceChildren(queue);
    };
    const renderCorrectionEditor=(order:SavedOrder)=>{
      const editor=doc.createElement('section');editor.className='pos-card';
      editor.append(Object.assign(doc.createElement('h3'),{textContent:'Correct '+order.order_number+' · revision '+order.revision_number}));
      const canAuthorize=session!.role==='owner'||session!.role==='manager';
      if(!canAuthorize)status(editor,'A manager or owner must sign in on this paired device before saved-order corrections can be authorized.');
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
      const table=doc.createElement('input');table.placeholder='Dining table ID';table.value=order.dining_table_id??'';
      const orderNotes=doc.createElement('textarea');orderNotes.placeholder='Order notes';orderNotes.value=order.notes??'';
      editor.append(type,table,orderNotes);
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
      const submit=doc.createElement('button');submit.textContent='Submit correction';submit.disabled=!canAuthorize;
      submit.addEventListener('click',async()=>{
        submit.disabled=true;
        try{
          if(correctionCart.snapshot().lines.length===0)throw new Error('A saved order must retain at least one active item.');
          correctionCart.setOrderDetails({order_type:type.value as SavedOrder['order_type'],
            dining_table_id:type.value==='dine_in'?table.value.trim():null,notes:orderNotes.value||null});
          const reason=doc.defaultView?.prompt('Reason for this saved-order correction (required).')??'';
          if(!reason.trim())throw new Error('A correction reason is required.');
          const pin=doc.defaultView?.prompt('Enter your existing owner/manager PIN (6–12 digits).')??'';
          if(!/^\d{6,12}$/.test(pin))throw new Error('A valid owner/manager PIN is required.');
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
      const orders=Array.isArray(data.orders)?data.orders:[];
      if(!orders.length)status(savedList,'No open, unpaid saved orders are available for correction.');
      for(const order of orders){
        const card=doc.createElement('article');card.className='pos-card';
        card.append(Object.assign(doc.createElement('strong'),{textContent:order.order_number+' · '+order.status.toUpperCase()}));
        status(card,order.order_type.replace('_',' ')+' · revision '+order.revision_number+' · '+(order.total_minor/100).toFixed(2)+' '+order.currency);
        for(const line of order.lines)status(card,line.quantity+' × '+line.item_name_snapshot);
        const edit=doc.createElement('button');edit.textContent='Correct saved order';edit.addEventListener('click',()=>renderCorrectionEditor(order));card.append(edit);savedList.append(card);
      }
    };
    const refreshSaved=doc.createElement('button');refreshSaved.textContent='Refresh saved orders';
    refreshSaved.addEventListener('click',()=>void refreshSavedOrders().catch(error=>{savedStatus.textContent=error instanceof Error?error.message:'Could not load saved orders.';}));
    savedPanel.append(refreshSaved);panel.append(savedPanel);content.replaceChildren(panel);
    void refreshSavedOrders().catch(error=>{savedStatus.textContent=error instanceof Error?error.message:'Could not load saved orders.';});
    void renderOutbox();

  };
  renderPairing();
  return cleanup;
}
