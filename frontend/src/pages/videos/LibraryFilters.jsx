import * as Popover from '@animate-ui/react/primitives/radix-ui/popover';
import {Icon} from '../../components/ui/Identity.jsx';
import {Field} from '../../components/ui/Forms.jsx';
import {Input} from '../../components/ui/Input.jsx';
import {Button} from '../../components/ui/Surfaces.jsx';

const fields={status:'Status',creator:'Creator',game:'Game',from:'From',to:'To'};
export default function LibraryFilters({filters,setFilters}){
  const change=(key,value)=>setFilters(current=>({...current,page:1,[key]:value}));
  const active=Object.keys(fields).filter(k=>filters[k]);
  return <div className="library-tools"><label className="library-search"><Icon name="search"/><Input aria-label="Search video titles" placeholder="Search video titles…" type="search" maxLength={200} value={filters.search||''} onChange={e=>change('search',e.target.value)}/></label>
  <Popover.Root><Popover.Trigger asChild><Button type="button" variant="secondary" className="filter-button"><Icon name="filter"/>Filters{active.length>0&&<span>{active.length}</span>}</Button></Popover.Trigger><Popover.Portal><Popover.Content collisionPadding={12} aria-label="Video filters" className="cf-pop library-filters" align="end" sideOffset={8}>
  <header><strong>Filter footage</strong><Popover.Close asChild><Button type="button" variant="icon" aria-label="Close filters"><Icon name="close"/></Button></Popover.Close></header>{Object.entries(fields).map(([key,label])=><Field key={key} label={label} type={['from','to'].includes(key)?'date':'text'} value={filters[key]||''} onChange={e=>change(key,e.target.value)}/>)}<Button type="button" variant="secondary" onClick={()=>setFilters(({search,limit})=>({search,limit,page:1}))} disabled={!active.length}>Clear filters</Button></Popover.Content></Popover.Portal></Popover.Root></div>;
}
