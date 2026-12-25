/// <reference types="vite/client" />
const files=import.meta.glob<string>('./pine-templates/*.pine',{query:'?raw',import:'default',eager:true})

export const pineTemplateSource=(id:string)=>files[`./pine-templates/${id}.pine`]
