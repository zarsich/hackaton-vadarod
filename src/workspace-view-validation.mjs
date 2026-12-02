const operations=new Set([undefined,'gt','gte','lt','lte','number','ne','contains','empty']);
const numeric=new Set(['gt','gte','lt','lte','number']);
const assert=condition=>{if(!condition)throw Error('Invalid view query');};

export function validateViewQuery(columns,input={}){
  assert(input&&typeof input==='object'&&!Array.isArray(input));
  const {filters:rawFilters=[],sort}=input;
  assert(Array.isArray(rawFilters)&&rawFilters.length<=12);
  const filters=rawFilters.map(item=>{
    assert(item&&columns.includes(item.column)&&operations.has(item.op));
    const {column,op,values=op==='empty'?[]:null}=item;
    assert(Array.isArray(values)&&values.length<21&&(op==='empty'?values.length===0:values.length>0));
    assert(values.every(value=>typeof value==='string'&&value.trim().length>0&&value.length<=400));
    const clean=[...new Set(values.map(value=>value.trim()))];
    if(numeric.has(op))assert(clean.length===1&&/^-?\d{1,12}(?:[.,]\d{1,2})?$/u.test(clean[0]));
    return {column,...(op&&{op}),values:clean};
  });
  if(sort!=null)assert(columns.includes(sort.column)&&['asc','desc'].includes(sort.direction));
  return {filters,...(sort&&{sort:{column:sort.column,direction:sort.direction}})};
}
