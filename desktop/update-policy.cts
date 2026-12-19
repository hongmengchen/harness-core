interface UpdateState {
 platform:string;packaged:boolean;downloaded:boolean;enabled:boolean;windowVisible:boolean
 idleSeconds:number;jobs:Iterable<{busy?:boolean;pending?:boolean}>;settingsWriting:boolean|number;quitting:boolean
}
interface Version {version:string;web?:boolean}
export function canAutoInstall({ platform, packaged, downloaded, enabled, windowVisible, idleSeconds, jobs, settingsWriting, quitting }:UpdateState) {
  return platform === 'win32' && packaged && downloaded && enabled && !windowVisible && idleSeconds >= 300 && !settingsWriting && !quitting && ![...jobs].some(job => job.busy || job.pending)
}
export function autoCandidate(entry:Version,current?:Version & {enabled:boolean;locked?:boolean}){
  const semver=require('semver')
  return !!current?.enabled && !current.locked && !current.web && !entry.web &&
    !!semver.valid(current.version) && !!semver.valid(entry.version) &&
    !semver.prerelease(entry.version) && semver.gt(entry.version,current.version)
}
export function transfer(received:number,total:number,bytesPerSecond:number){
  const size=Math.max(0,Number(received)||0)
  const known=total>0 && size<=total
  return {received:size,total:known?total:0,percent:known?Math.floor(size/total*100):null,speed:Math.max(0,Math.round(bytesPerSecond||0))}
}

// A system that was already idle when a release appeared still gets a preview window.
export function previews(clock=Date.now){
  const noticed=new Map<string,{version:string;at:number}>()
  return {
    record(id:string,version:string){
      if(noticed.get(id)?.version===version)return false
      noticed.set(id,{version,at:clock()})
      return true
    },
    ready(id:string,version:string){
      const item=noticed.get(id)
      return item?.version===version && clock()-item.at>=300000
    }
  }
}
