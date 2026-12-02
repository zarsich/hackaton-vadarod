export function requireThat(condition,message,status=400){
  if(!condition)throw Object.assign(new Error(message),{status});
}
