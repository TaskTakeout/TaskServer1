/**
 * Task API Benchmark and Test Suite
 *
 * This script tests the Task API with various operations and measures performance.
 *
 * Usage:
 *   node benchmark.js
 *
 * Prerequisites:
 *   - Server must be running (node server.js)
 *   - You must have created a user via OAuth login first
 *   - Set BENCHMARK_API_KEY environment variable with a valid API key
 */

const API_BASE = process.env.API_BASE || 'http://localhost:3003';
const API_KEY = process.env.BENCHMARK_API_KEY;

if (!API_KEY) {
  console.error('❌ Error: BENCHMARK_API_KEY environment variable not set');
  console.error('\nTo run benchmarks:');
  console.error('1. Login via OAuth: http://localhost:3003/auth/v1/oauth/google/login');
  console.error('2. Create an API key via the API or web UI');
  console.error('3. Run: BENCHMARK_API_KEY=your_key node benchmark.js\n');
  process.exit(1);
}

const stats = {
  total: 0,
  passed: 0,
  failed: 0,
  times: {}
};

async function request(method, path, body = null, headers = {}) {
  const url = `${API_BASE}${path}`;
  const options = {
    method,
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      ...headers
    }
  };

  if (body) {
    options.body = JSON.stringify(body);
  }

  const start = Date.now();
  const response = await fetch(url, options);
  const duration = Date.now() - start;

  let data;
  const contentType = response.headers.get('content-type');
  if (contentType && contentType.includes('application/json')) {
    data = await response.json();
  } else {
    data = await response.text();
  }

  return { response, data, duration };
}

function test(name, fn) {
  return async () => {
    stats.total++;
    try {
      const start = Date.now();
      await fn();
      const duration = Date.now() - start;
      stats.passed++;
      stats.times[name] = duration;
      console.log(`✓ ${name} (${duration}ms)`);
    } catch (error) {
      stats.failed++;
      console.error(`✗ ${name}`);
      console.error(`  ${error.message}`);
    }
  };
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message || 'Assertion failed');
  }
}

// Test suite
const tests = [];

tests.push(test('Health check', async () => {
  const { response, data } = await request('GET', '/health');
  assert(response.ok, 'Health check failed');
  assert(data.status === 'ok', 'Server status not ok');
}));

tests.push(test('Create task', async () => {
  const { response, data } = await request('POST', '/task/v1/tasks', {
    title: 'Benchmark test task',
    description: 'Created by benchmark script',
    priority: 50
  });
  assert(response.status === 201, `Expected 201, got ${response.status}`);
  assert(data.id, 'Task ID not returned');
  assert(data.title === 'Benchmark test task', 'Title mismatch');
  global.testTaskId = data.id; // Save for later tests
}));

tests.push(test('Get task by ID', async () => {
  assert(global.testTaskId, 'No task ID from previous test');
  const { response, data } = await request('GET', `/task/v1/tasks/${global.testTaskId}`);
  assert(response.ok, 'Failed to get task');
  assert(data.id === global.testTaskId, 'Task ID mismatch');
}));

tests.push(test('ETag support on GET', async () => {
  const { response } = await request('GET', `/task/v1/tasks/${global.testTaskId}`);
  assert(response.headers.get('etag'), 'ETag header not present');
}));

tests.push(test('List tasks', async () => {
  const { response, data } = await request('GET', '/task/v1/tasks');
  assert(response.ok, 'Failed to list tasks');
  assert(Array.isArray(data.data), 'Data is not an array');
  assert(typeof data.total === 'number', 'Total not a number');
}));

tests.push(test('List tasks with pagination', async () => {
  const { response, data } = await request('GET', '/task/v1/tasks?limit=5&offset=0');
  assert(response.ok, 'Failed to list tasks with pagination');
  assert(data.data.length <= 5, 'Limit not respected');
}));

tests.push(test('Update task', async () => {
  const { response, data } = await request('PATCH', `/task/v1/tasks/${global.testTaskId}`, {
    completed: true,
    priority: 99
  });
  assert(response.ok, 'Failed to update task');
  assert(data.completed === true, 'Task not marked completed');
  assert(data.priority === 99, 'Priority not updated');
  assert(data.completion_date, 'Completion date not set');
}));

tests.push(test('Filter completed tasks', async () => {
  const { response, data } = await request('GET', '/task/v1/tasks?completed=true');
  assert(response.ok, 'Failed to filter tasks');
  assert(data.data.every(t => t.completed), 'Non-completed task in results');
}));

tests.push(test('Create task with tags', async () => {
  const { response, data } = await request('POST', '/task/v1/tasks', {
    title: 'Tagged task',
    tags: ['benchmark', 'testing']
  });
  assert(response.status === 201, `Expected 201, got ${response.status}`);
  assert(Array.isArray(data.tags), 'Tags not an array');
  assert(data.tags.includes('benchmark'), 'Tag not saved');
}));

tests.push(test('Create hierarchical tasks', async () => {
  const { data: parent } = await request('POST', '/task/v1/tasks', {
    title: 'Parent task'
  });

  const { response, data: child } = await request('POST', '/task/v1/tasks', {
    title: 'Child task',
    parent_id: parent.id
  });

  assert(response.status === 201, 'Failed to create child task');
  assert(child.parent_id === parent.id, 'Parent relationship not set');
}));

tests.push(test('Export tasks', async () => {
  const { response, data } = await request('GET', '/task/v1/tasks/export');
  assert(response.ok, 'Failed to export tasks');
  assert(Array.isArray(data), 'Export data not an array');
}));

tests.push(test('Validation: missing title', async () => {
  const { response, data } = await request('POST', '/task/v1/tasks', {
    description: 'No title'
  });
  assert(response.status === 422, `Expected 422, got ${response.status}`);
  assert(data.code === 'VALIDATION_ERROR', 'Wrong error code');
}));

tests.push(test('Rate limiting headers', async () => {
  const { response } = await request('GET', '/task/v1/tasks');
  assert(response.headers.get('x-ratelimit-limit'), 'Rate limit header not present');
}));

tests.push(test('Delete task', async () => {
  const { response } = await request('DELETE', `/task/v1/tasks/${global.testTaskId}`);
  assert(response.status === 204, `Expected 204, got ${response.status}`);

  // Verify deletion
  const { response: getResponse } = await request('GET', `/task/v1/tasks/${global.testTaskId}`);
  assert(getResponse.status === 404, 'Task not deleted');
}));

// Performance benchmark
tests.push(test('Performance: Create 100 tasks', async () => {
  const promises = [];
  for (let i = 0; i < 100; i++) {
    promises.push(request('POST', '/task/v1/tasks', {
      title: `Performance test ${i}`,
      priority: i % 100
    }));
  }
  const results = await Promise.all(promises);
  assert(results.every(r => r.response.status === 201), 'Some tasks failed to create');
}));

tests.push(test('Performance: List tasks', async () => {
  const { response, duration } = await request('GET', '/task/v1/tasks?limit=100');
  assert(response.ok, 'Failed to list tasks');
  assert(duration < 500, `List took ${duration}ms (expected < 500ms)`);
}));

// Run all tests
async function runTests() {
  console.log('🧪 Task API Benchmark & Test Suite\n');
  console.log(`API Base: ${API_BASE}`);
  console.log(`Using API Key: ${API_KEY.substring(0, 12)}...\n`);

  for (const testFn of tests) {
    await testFn();
  }

  console.log('\n' + '='.repeat(50));
  console.log(`Results: ${stats.passed}/${stats.total} passed, ${stats.failed} failed`);

  if (stats.failed === 0) {
    console.log('✓ All tests passed!');
  } else {
    console.log(`✗ ${stats.failed} test(s) failed`);
  }

  // Performance summary
  console.log('\nPerformance Summary:');
  const perfTests = Object.entries(stats.times)
    .filter(([name]) => name.startsWith('Performance:'))
    .sort((a, b) => b[1] - a[1]);

  if (perfTests.length > 0) {
    perfTests.forEach(([name, duration]) => {
      console.log(`  ${name}: ${duration}ms`);
    });
  }

  console.log('='.repeat(50) + '\n');

  process.exit(stats.failed === 0 ? 0 : 1);
}

runTests().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
