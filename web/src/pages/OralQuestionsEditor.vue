<script setup lang="ts">
import type { OralQuestion } from '../api'

const props = defineProps<{ questions: OralQuestion[] }>()

function add() {
  props.questions.push({ id: crypto.randomUUID(), text: '', followUp: '', rubric: '', points: 20 })
}
</script>

<template>
  <div v-if="!questions.length" class="empty-small">暂无口头面试题目</div>
  <div v-for="(question, index) in questions" :key="question.id" class="question">
    <div class="question-head">
      <strong>第 {{ index + 1 }} 题</strong>
      <button type="button" class="text-button danger" @click="questions.splice(index, 1)">删除题目</button>
    </div>
    <div class="form-grid">
      <label class="wide">面试问题<input v-model="question.text" maxlength="500"></label>
      <label>允许追问的范围<input v-model="question.followUp" maxlength="1000" placeholder="选填"></label>
      <label>分值<input v-model.number="question.points" type="number" min="1" max="100" required></label>
      <label class="wide">
        评分规则<textarea v-model="question.rubric" rows="2" maxlength="2000"
          placeholder="描述满分和部分得分条件"></textarea>
      </label>
    </div>
  </div>
  <button type="button" class="secondary" :disabled="questions.length >= 30" @click="add">添加面试题</button>
</template>
