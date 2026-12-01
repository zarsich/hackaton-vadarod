export function displayCell(value){
  return value==null||typeof value==='string'&&!value.trim()?'—':String(value);
}
export function workspaceCsv(columns,rows){
  const field=value=>{
    let text=value==null?'':String(value);
    if(/^[\t\r\n]|^\s*[=+@-]/u.test(text)&&!/^-?\d+(?:[.,]\d+)?$/u.test(text))text="'"+text;
    return '"'+text.replaceAll('"','""')+'"';
  };
  return [columns,...rows].map(row=>row.map(field).join(';')).join('\r\n');
}

export function createSubmission(makeId){
  let inFlight=false,signature=null,requestId;
  return {
    begin(payload){
      if(inFlight)return null;
      const key=JSON.stringify(payload);
      if(signature!==key)requestId=makeId();
      signature=key;inFlight=true;
      return {...payload,requestId};
    },
    failed(){inFlight=false;},
    finished(){inFlight=false;signature=null;requestId=undefined;},
  };
}
