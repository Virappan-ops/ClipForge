import {useEffect,useState} from 'react';
export function useTheme(){
  const [theme,setTheme]=useState(()=>{const value=localStorage.getItem('theme');return ['light','dark'].includes(value)?value:'system'});
  useEffect(()=>{const media=matchMedia('(prefers-color-scheme: dark)');
    const apply=()=>{document.documentElement.dataset.theme=theme==='system'?(media.matches?'dark':'light'):theme};
    apply();localStorage.setItem('theme',theme);media.addEventListener('change',apply);return ()=>media.removeEventListener('change',apply);
  },[theme]);
  return {theme,setTheme};
}
