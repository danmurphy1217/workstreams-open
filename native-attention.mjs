import { randomUUID } from 'node:crypto';

// Antigravity CLI 1.5.30 emits distinct OSC 9 permission and readiness
// signals. Readiness marks a reply after a submitted turn, not a blocker.
export function antigravityAttention(){
  let state='text', value='', pending=null, awaitingReply=false, needsInput=false;
  const blocking=()=>['tool-confirmation','terminal-input'].includes(pending?.kind);
  const alert='9;Antigravity CLI needs tool confirmation';
  const ready='9;Antigravity CLI is ready for input';
  function finish(){
    if(value===alert&&pending?.kind!=='tool-confirmation'){
      pending={id:randomUUID(),kind:'tool-confirmation'};
    }
    // Antigravity's OSC 9;4 warning means an interactive UI is waiting.
    // The hidden progress bar alone does not mean an agent turn completed.
    if(/^9;4;4(?:;\d{1,3})?$/.test(value)){
      needsInput=true;
      if(!blocking())pending={id:randomUUID(),kind:'terminal-input'};
    }
    if(/^9;4;0(?:;\d{1,3})?$/.test(value)){
      if(needsInput&&blocking())pending=null;
      needsInput=false;
    }
    if(value===ready){
      if(awaitingReply){
        pending={id:randomUUID(),kind:'reply-ready'};
        awaitingReply=false;
      }else if(blocking())pending=null;
      needsInput=false;
    }
    value='';state='text';
  }
  return {
    read:()=>pending,
    didSubmit(){
      // Enter in a tool UI answers the tool, not a new conversation turn.
      if(blocking())return;
      pending=null;
      awaitingReply=true;
    },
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
