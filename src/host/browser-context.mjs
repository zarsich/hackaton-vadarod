import {randomUUID} from 'node:crypto';

export function browserOwner(req,res){
  const found=/(?:^|;\s*)saldo_instruments=([a-f0-9-]{36})(?:;|$)/.exec(req.headers.cookie||'');
  if(found)return found[1];
  const id=randomUUID();
  res.setHeader('Set-Cookie','saldo_instruments='+id+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000'+(req.socket.encrypted?'; Secure':''));
  return id;
}
export function localAccess(req){
  return ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)&&
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host||'');
}
