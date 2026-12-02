// Keep localized amounts and their currency together when wrapping financial rows.
const amountWithCurrency=/-?\d+(?:[ \u00a0\u202f]\d{3})*,\d{2}[ \u00a0\u202f]+[A-Z]{3}(?![A-Z])/gu;

export function financeText(value,escape){
  const text=String(value??'—');
  let html='',start=0;
  for(const match of text.matchAll(amountWithCurrency)){
    html+=escape(text.slice(start,match.index))+'<span class="financeAmount">'+escape(match[0].replace(/\s/gu,'\u00a0'))+'</span>';
    start=match.index+match[0].length;
  }
  return html+escape(text.slice(start));
}
