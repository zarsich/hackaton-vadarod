export function ollamaURL(path){
  const base=new URL(process.env.SALDO_OLLAMA_URL||'http://127.0.0.1:11434');
  if(!['http:','https:'].includes(base.protocol)||!['127.0.0.1','localhost','[::1]','host.docker.internal','ollama'].includes(base.hostname)||
    base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw Error('Use a local Ollama endpoint.');
  return new URL(path,base).href;
}
