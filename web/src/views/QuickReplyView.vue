<template>
  <div class="quick-reply-view">
    <div class="container" v-if="!submitted">
      <h1>Are you safe?</h1>
      <p>Please update your status.</p>
      <div class="actions">
        <button class="btn safe" :disabled="submitting" @click="submit('safe')">I am Safe</button>
        <button class="btn help" :disabled="submitting" @click="submit('need_help')">Need Help</button>
        <button class="btn trapped" :disabled="submitting" @click="submit('trapped')">Trapped</button>
      </div>
      <p v-if="error" class="error">{{ error }}</p>
    </div>
    <div class="container" v-else>
      <h1>Status Updated</h1>
      <p>Your status has been sent to emergency responders.</p>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useRoute } from 'vue-router';
import { submitQuickReply } from '../api.js';

const route = useRoute();
const token = route.params.token;

const submitting = ref(false);
const submitted = ref(false);
const error = ref('');

async function submit(status) {
  submitting.value = true;
  error.value = '';

  let lat = null;
  let lng = null;

  try {
    if (navigator.geolocation) {
      const pos = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 5000 });
      });
      lat = pos.coords.latitude;
      lng = pos.coords.longitude;
    }
  } catch (err) {
    console.warn("GPS failed, continuing without high-precision location.", err);
  }

  try {
    await submitQuickReply(token, status, lat, lng);
    submitted.value = true;
  } catch (_err) {
    error.value = "Failed to update status. Please try again.";
  } finally {
    submitting.value = false;
  }
}
</script>

<style scoped>
.quick-reply-view {
  display: flex;
  justify-content: center;
  align-items: center;
  min-height: 100vh;
  background: #f3f4f6;
  font-family: sans-serif;
  padding: 16px;
}
.container {
  background: white;
  padding: 32px;
  border-radius: 12px;
  box-shadow: 0 4px 12px rgba(0,0,0,0.1);
  text-align: center;
  max-width: 400px;
  width: 100%;
}
h1 {
  font-size: 24px;
  margin-bottom: 8px;
  color: #111827;
}
p {
  color: #6b7280;
  margin-bottom: 24px;
}
.actions {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.btn {
  padding: 16px;
  font-size: 18px;
  font-weight: bold;
  border: none;
  border-radius: 8px;
  cursor: pointer;
  color: white;
  transition: opacity 0.2s;
}
.btn:active {
  opacity: 0.8;
}
.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.btn.safe { background: #10b981; }
.btn.help { background: #f59e0b; }
.btn.trapped { background: #ef4444; }
.error {
  color: #ef4444;
  margin-top: 16px;
  font-weight: bold;
}
</style>