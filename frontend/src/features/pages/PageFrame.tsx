import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useI18n } from "../../lib/i18n";

type PageFrameTone = "trading"|"earn"|"assets"|"support"|"account"|"orders"|"market";

export function PageFrame({eyebrow,title,description,children,className="",tone,backTo,backState,action,onBack,stackActionOnMobile=false}:{eyebrow?:string;title:string;description?:string;children:ReactNode;className?:string;tone:PageFrameTone;backTo?:string;backState?:unknown;action?:ReactNode;onBack?:()=>void;stackActionOnMobile?:boolean}){
 const {t}=useI18n();
 const stackAction=stackActionOnMobile&&Boolean(action);
 return <div className={`${className} tone-${tone} mx-auto flex w-full max-w-[1520px] min-w-0 flex-col gap-5 p-3 sm:p-4 md:p-6 lg:p-8`}><div className={`flex min-w-0 items-center gap-x-3 ${stackAction?"flex-wrap gap-y-1 sm:flex-nowrap":""} ${className.includes("funds-flow-page")?"mx-auto w-full max-w-3xl justify-start":"justify-start"}`}>{onBack?<button type="button" onClick={onBack} className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand-border text-brand-text-muted transition-colors hover:border-brand-accent/40 hover:text-brand-text" aria-label={t("Back")}><ArrowLeft className="h-4 w-4"/></button>:backTo?<Link to={backTo} state={backState} className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand-border text-brand-text-muted transition-colors hover:border-brand-accent/40 hover:text-brand-text" aria-label={t("Back")}><ArrowLeft className="h-4 w-4"/></Link>:null}<h1 className="type-page-title min-w-0 truncate text-brand-text">{t(title)}</h1>{action ? <div className={stackAction?"ml-auto flex shrink-0 basis-full justify-end sm:basis-auto":"ml-auto shrink-0"}>{action}</div> : null}</div>{children}</div>;
}
