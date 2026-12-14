import { randomUUID } from 'node:crypto';

// Antigravity CLI 1.5.30 sends desktop notifications as OSC 9. Consume
// only its explicit permission/readiness signals, never human-readable
// terminal text, bells, or the ordinary completion notification as an ask.
export function antigravityAttention(){
  let state='text', value='', pending=null;
  const alert='9;Antigravity CLI needs tool confirmation';
  const ready='9;Antigravity CLI is ready for input';
  function finish(){
    if(value===alert)pending??={id:randomUUID(),kind:'tool-confirmation'};
    if(value===ready)pending=null;
    value='';state='text';
  }
  return {
    read:()=>pending,
    consume(text){
      for(const char of text){
        if(state==='text'){
          if(char==='\x1b')state='esc';
        }else if(state==='esc'){
          state=char===']'?'osc':char==='\x1b'?'esc':'text';
        }else if(state==='osc'){
          if(char==='\x07')finish();
          else if(char==='\x1b')state='osc-esc';
          else if(value.length<128)value+=char;
          else state='discard';
        }else if(state==='osc-esc'){
          if(char==='\\')finish();
          else {value='';state=char===']'?'osc':char==='\x1b'?'esc':'text';}
        }else if(state==='discard'){
          if(char==='\x07'){value='';state='text';}
          else if(char==='\x1b')state='discard-esc';
        }else if(state==='discard-esc'){
          if(char==='\\'||char==='\x07'){value='';state='text';}
          else if(char!=='\x1b')state='discard';
        }
      }
    }
  };
}
