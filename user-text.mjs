// Exact user-authored work input. Reject oversize submissions rather than silently clip them.
export const USER_TEXT_LIMIT=100_000;
export function userText(value,label,{optional=false}={}){
  if(optional&&(value==null||value==='')) return '';
  if(typeof value!=='string'||!value.trim()) throw Error('Enter '+label+'.');
  if(value.length>USER_TEXT_LIMIT) throw Error(label+' exceeds '+USER_TEXT_LIMIT.toLocaleString('en-US')+' characters. Your input has not been changed; split it into messages.');
  return value;
}
