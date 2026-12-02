const sourceRank={calendar:0,registry:1,erp:2,bank:3};
const statusRank={scheduled:0,cancelled:1,reserved:2,paid:3};

export function resolveFinancialLinks(events){
  const groups=new Map(),scopeByLink=new Map(),warnings=[];
  const keys=event=>[
    event.linkId&&JSON.stringify(['link',event.currency,event.direction,event.linkId]),
    event.externalId&&event.externalNamespace&&JSON.stringify(['external',event.currency,event.direction,event.externalNamespace,event.externalId]),
  ].filter(Boolean);
  for(const event of events){
    for(const identity of [event.linkId&&JSON.stringify(['link',event.linkId]),
      event.externalId&&event.externalNamespace&&JSON.stringify(['external',event.externalNamespace,event.externalId])].filter(Boolean)){
      const scope=scopeByLink.get(identity)??[];
      scope.push(event);scopeByLink.set(identity,scope);
    }
    const identities=keys(event);
    const matches=new Set(identities.map(key=>groups.get(key)).filter(Boolean));
    const merged={members:[...matches].flatMap(group=>group.members).concat(event),keys:new Set(identities)};
    for(const group of matches)for(const key of group.keys)merged.keys.add(key);
    for(const key of merged.keys)groups.set(key,merged);
  }
  for(const candidates of scopeByLink.values()){
    const scopes=new Set(candidates.map(e=>e.currency+':'+e.direction));
    if(scopes.size>1)warnings.push({code:'LINKED_SCOPE_MISMATCH',eventIds:candidates.map(e=>e.id)});
  }
  const survivors=new Set(events);
  for(const group of new Set(groups.values())){
    const {members}=group;
    if(members.length<2)continue;
    if(new Set(members.map(e=>e.amount)).size>1||new Set(members.map(e=>e.date)).size>1){
      warnings.push({code:'LINKED_VALUE_MISMATCH',eventIds:members.map(e=>e.id)});
    }
    const accountIds=new Set(members.map(e=>e.accountId).filter(Boolean));
    if(accountIds.size>1)warnings.push({code:'LINKED_ACCOUNT_MISMATCH',eventIds:members.map(e=>e.id)});
    if(new Set(members.map(e=>e.amount)).size>1||accountIds.size>1)continue;
    const rank=event=>(statusRank[event.status]??0)*4+(sourceRank[event.sourceType]??0);
    const winner=[...members].sort((a,b)=>rank(b)-rank(a)||a.id.localeCompare(b.id,'en'))[0];
    for(const event of members)if(event!==winner)survivors.delete(event);
  }

  const probable=new Map();
  for(const event of survivors){
    if(event.status!=='scheduled'||!event.counterparty)continue;
    const hint=JSON.stringify([event.date,event.amount,event.currency,event.direction,event.counterparty.trim().toLowerCase()]);
    const group=probable.get(hint)??[];
    group.push(event);probable.set(hint,group);
  }
  for(const group of probable.values())if(group.length>1){
    warnings.push({code:'UNLINKED_PROBABLE_DUPLICATE',eventIds:group.map(e=>e.id)});
  }
  return {events:[...survivors],warnings};
}
