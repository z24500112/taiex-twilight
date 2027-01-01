// 通行密鑰 (user, 2027-01-02): what the browser is asked and what it answers,
// between the JSON of internal/httpapi/passkey.go and the browser's own objects.
// The newer parseRequestOptionsFromJSON() and toJSON() do the same, but not in
// every browser that has passkeys.

type Json = Record<string, any>

export type Passkey = {id:number;name:string;synced:boolean;current:boolean;created_at:string;last_used_at:string|null}
export type PasskeyList = {items:Passkey[];limit:number;
  /** Whether this address has passkeys, and which one does when it has not. */
  available:boolean;elsewhere:string;
  hint_off?:boolean;
  /** Signed in so recently that adding one takes no confirmation. */
  fresh?:boolean;
  accepted?:{rpId:string;userId:string;allAcceptedCredentialIds:string[]}}

export function fromBase64url(value:string):Uint8Array<ArrayBuffer> {
  const text=atob(value.replace(/-/g,'+').replace(/_/g,'/'))
  return Uint8Array.from(text,c=>c.charCodeAt(0))
}
export function toBase64url(value:ArrayBuffer|Uint8Array):string {
  let text=''
  for (const b of new Uint8Array(value)) text+=String.fromCharCode(b)
  return btoa(text).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
}

const named=(list?:Json[])=>list?.map(c=>({...c,id:fromBase64url(c.id)})) as PublicKeyCredentialDescriptor[]|undefined
export const creationOptions=(o:Json)=>({...o,challenge:fromBase64url(o.challenge),user:{...o.user,id:fromBase64url(o.user.id)},excludeCredentials:named(o.excludeCredentials)??[]}) as unknown as PublicKeyCredentialCreationOptions
export const requestOptions=(o:Json)=>({...o,challenge:fromBase64url(o.challenge),allowCredentials:named(o.allowCredentials)??[]}) as unknown as PublicKeyCredentialRequestOptions

/** A new passkey, or what one signed, as the server reads it. */
export function credentialJSON(c:PublicKeyCredential):Json {
  const r=c.response as AuthenticatorAttestationResponse&AuthenticatorAssertionResponse,id=toBase64url(c.rawId)
  return {id,rawId:id,type:c.type,clientExtensionResults:{},...(c.authenticatorAttachment?{authenticatorAttachment:c.authenticatorAttachment}:{}),
    response:{clientDataJSON:toBase64url(r.clientDataJSON),...(r.attestationObject
      ?{attestationObject:toBase64url(r.attestationObject),transports:r.getTransports?.()??[]}
      :{authenticatorData:toBase64url(r.authenticatorData),signature:toBase64url(r.signature),...(r.userHandle?{userHandle:toBase64url(r.userHandle)}:{})})}}
}

export const passkeysSupported=(w:{isSecureContext?:boolean;PublicKeyCredential?:unknown;navigator?:{credentials?:unknown}})=>!!(w.isSecureContext&&w.PublicKeyCredential&&w.navigator?.credentials)

/** Why the browser gave nothing, or '' when it was the page that stopped it. */
export function passkeyProblem(e:unknown,adding=false):string {
  const {name,message}=e as Error
  switch (name) {
    case 'AbortError':return ''
    case 'NotAllowedError':return adding?'沒有建立通行密鑰，可能是取消了或等候太久。可以再試一次。':'沒有完成驗證，可能是取消了或等候太久。可以再試一次。'
    case 'InvalidStateError':return adding?'這台裝置或密碼管理工具已經有暮盤的通行密鑰，不必再新增。':'通行密鑰目前不能使用，請再試一次。'
    case 'SecurityError':return '這個網址不能使用通行密鑰。'
    case 'NotSupportedError':case 'ConstraintError':return '這台裝置沒有指紋、臉部或螢幕鎖可用，不能建立通行密鑰。'
    default:return message||'通行密鑰目前不能使用，請再試一次。'
  }
}

/** Tells the browser's list of passkeys what the site has, where it listens. */
export const tellAccepted=(list:PasskeyList['accepted'])=>{if(list)void (window.PublicKeyCredential as any)?.signalAllAcceptedCredentials?.(list)?.catch?.(()=>{})}
export const tellUnknown=(rpId:string,credentialId:string)=>{void (window.PublicKeyCredential as any)?.signalUnknownCredential?.({rpId,credentialId})?.catch?.(()=>{})}
